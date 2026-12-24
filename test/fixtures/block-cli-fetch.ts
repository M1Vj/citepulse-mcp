Object.defineProperty(globalThis, "fetch", {
  value: () => { process.stderr.write("TEST_BLOCKED_FETCH\n"); process.exit(86); },
  writable: false, configurable: false,
});
