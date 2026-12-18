// Isolated regression host for previously shipped editors. No route or runtime switch
// in the public app can mount these pages. The production Web build is never modified.
const { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, mkdtempSync, writeFileSync } = require("node:fs");
const { basename, join, resolve } = require("node:path");
const { execFileSync } = require("node:child_process");

module.exports = function buildRetiredPages() {
  const web = resolve(__dirname, "..");
  const id = readFileSync(join(web, ".next/BUILD_ID"), "utf8").trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw Error("Missing production build ID");
  const parent = resolve(web, "../../dist");
  mkdirSync(parent, { recursive: true });
  const previous = join(parent, "retired-web-" + id + ".txt");
  if (existsSync(previous)) {
    const dir = join(parent, basename(readFileSync(previous, "utf8")));
    if (/^retired-web-[a-zA-Z0-9]+$/.test(basename(dir)) && existsSync(join(dir, ".next/BUILD_ID"))) return dir;
  }
  const dir = mkdtempSync(join(parent, "retired-web-"));
  for (const name of ["next.config.ts", "postcss.config.mjs", "package.json", "public", "src"]) {
    cpSync(join(web, name), join(dir, name), { recursive: true });
  }
  cpSync(join(__dirname, "retired-pages"), join(dir, "src/app"), { recursive: true });
  symlinkSync(join(web, "node_modules"), join(dir, "node_modules"), "junction");
  const config = JSON.parse(readFileSync(join(web, "tsconfig.json"), "utf8"));
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ ...config, extends: resolve(web, config.extends) }));
  execFileSync(process.execPath, [require.resolve("next/dist/bin/next"), "build", "--webpack"], {
    cwd: dir, stdio: "inherit", env: { PATH: process.env.PATH, HOME: process.env.HOME,
      NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1", NEXT_PUBLIC_API_BASE_URL: "http://127.0.0.1:3001" },
  });
  writeFileSync(previous, basename(dir));
  return dir;
};
