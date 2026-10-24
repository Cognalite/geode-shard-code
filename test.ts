// Keep the Native suite runnable without a dependency-only package.json.
const child = Bun.spawn([process.execPath, 'test', ...(process.argv.slice(2).length ? process.argv.slice(2) : ['./tests'])], {
  cwd: import.meta.dir, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit',
});
process.exit(await child.exited);
