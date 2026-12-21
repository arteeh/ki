const HERE = import.meta.dir;

const here   = (process.platform === "win32" ? "windows" : process.platform) + "-" + process.arch;
const target = process.argv[2] ?? "bun-" + here;
const out    = process.argv[3] ?? (target.includes("windows") ? "ki.exe" : "ki");

function run(cmd: string[]): void {
  const p = Bun.spawnSync(cmd, { cwd: HERE, stdio: ["inherit", "inherit", "inherit"] });
  if (p.exitCode !== 0) {
    throw new Error(cmd.join(" ") + ": exit " + p.exitCode);
  }
}

run(["bun", "run", "web"]);
run(["bun", "build", "--compile", "--minify", "--trim", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", "--target=" + target, "Cli.ts", "--outfile", out]);
