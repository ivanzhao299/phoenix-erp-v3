#!/usr/bin/env bash
# Local build only. Requires the API and static site from the same clean build.
set -Eeuo pipefail
umask 077
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
[[ $# == 0 && -s apps/api/dist/r0/main.js && -s apps/web/r0/out/index.html ]]
mkdir -p tmp/r0
dir=$(mktemp -d "$PWD/tmp/r0/pilot.XXXXXXXX")
mkdir "$dir/context"
# pnpm 9 deploy re-resolves ranges and requires registry metadata even after
# a frozen install. Reuse its content store, with only the reviewed workspace
# manifests in a fresh tree. Keep the virtual store inside the copied subtree.
mkdir -p "$dir/deps/apps/api" "$dir/deps/apps/web"
cp package.json pnpm-lock.yaml pnpm-workspace.yaml "$dir/deps/"
cp apps/api/package.json "$dir/deps/apps/api/"
cp apps/web/package.json "$dir/deps/apps/web/"
(
  cd "$dir/deps"
  CI=true pnpm --filter phoenix-erp-v3-nest install --frozen-lockfile --offline --prod --ignore-scripts \
    --virtual-store-dir=apps/api/node_modules/.pnpm --config.hoist-workspace-packages=false --config.cache-dir="$dir/metadata"
)
cmp pnpm-lock.yaml "$dir/deps/pnpm-lock.yaml"
mv "$dir/deps/apps/api/node_modules" "$dir/context/node_modules"
# Check the relocated links without traversing dependency cycles.
node - "$dir/context/node_modules" <<'NODE'
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const root = fs.realpathSync(process.argv[2]);
const { dependencies, devDependencies } = require('./apps/api/package.json');
const contained = file => assert.ok(fs.realpathSync(file).startsWith(root + path.sep), 'external dependency');
for (const name of Object.keys(dependencies)) contained(path.join(root, name));
for (const name of Object.keys(devDependencies)) {
  if (!Object.hasOwn(dependencies, name)) assert.ok(!fs.existsSync(path.join(root, name)), 'direct dev dependency');
}
function check(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) check(file);
    else if (entry.isSymbolicLink()) {
      assert.ok(!path.isAbsolute(fs.readlinkSync(file)), 'absolute dependency link');
      contained(file);
    }
  }
}
check(root);
console.log('PILOT_LOCKED_RUNTIME=PASS');
NODE
cp -R apps/web/r0/out "$dir/context/ui"
# Include only local JS reachable from the dedicated entry points. No legacy server,
# credentials, local environment, test fixtures or workspace directory in the context.
node - "$dir/context" <<'NODE'
const fs=require('node:fs'),path=require('node:path');
const root=path.resolve('apps/api/dist'),dest=process.argv[2],seen=new Set();
function include(file){
 if(!file.startsWith(root+'/')||seen.has(file))return;
 seen.add(file);
 const to=path.join(dest,'dist',path.relative(root,file));
 fs.mkdirSync(path.dirname(to),{recursive:true});fs.copyFileSync(file,to);
 for(const m of fs.readFileSync(file,'utf8').matchAll(/require\(["'](\.[^"']+)["']\)/g))
   include(require.resolve(path.resolve(path.dirname(file),m[1])));
}
for(const entry of ['main','install','retention'])include(path.join(root,'r0',entry+'.js'));
if(seen.has(path.join(root,'main.js')))throw Error('legacy entry');
console.log('PILOT_COMPILED_FILES='+seen.size);
NODE
docker build --network=none --provenance=mode=max --iidfile "$dir/id" -f deploy/Dockerfile.pilot "$dir/context"
id=$(cat "$dir/id")
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges "$id" /usr/local/bin/node -e '
if(!process.getuid()||require("fs").existsSync("dist/main.js"))process.exit(1);
require("./dist/r0/service");require("pg");require("sharp");require("bcrypt");
require("fs").accessSync("../web/r0/out/index.html",4);console.log("PILOT_NONROOT=PASS");'
echo "PILOT_IMAGE=$id"
