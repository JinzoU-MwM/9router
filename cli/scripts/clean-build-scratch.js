#!/usr/bin/env node
// clean-build-scratch.js — remove the build scratch tree from the CLI package.
//
// The Next build runs with HOME=cli/.build-home, so Next traces that scratch
// dir (jwt-secret, machine-id, an empty data.sqlite) into the standalone
// output and it lands at app/cli/.build-home/. npm publishes cli/app as-is,
// so without this the tarball ships a jwt-secret and a machine-id to every
// install.
//
// Runs as `prepack`: idempotent, no-op when the tree is already clean.
const fs = require("fs");
const path = require("path");

const cliDir = path.resolve(__dirname, "..");
const scratch = path.join(cliDir, "app", "cli", ".build-home");

if (fs.existsSync(scratch)) {
  fs.rmSync(scratch, { recursive: true, force: true });
  console.log("[pack] removed build scratch dir from the bundle");
} else {
  console.log("[pack] no build scratch dir in the bundle");
}
