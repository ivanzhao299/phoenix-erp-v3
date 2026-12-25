#!/usr/bin/env bash
# Local build only. Requires the API and static site from the same clean build.
set -Eeuo pipefail
umask 077
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
[[ $# == 0 && -s apps/api/dist/r0/main.js && -s apps/web/r0/out/index.html ]]
mkdir -p tmp/r0
dir=$(mktemp -d "$PWD/tmp/r0/pilot.XXXXXXXX")
mkdir "$dir/context"
CI=true pnpm --filter phoenix-erp-v3-nest deploy --offline --ignore-scripts --prod "$dir/deps"
mv "$dir/deps/node_modules" "$dir/context/node_modules"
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
