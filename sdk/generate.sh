#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="$here/generated"

spec="$here/.openapi-3.0.json"
python3 "$here/to30.py" "$here/openapi.json" "$spec"

gen() { (cd "$here" && npx --yes @openapitools/openapi-generator-cli generate -i "$spec" "$@"); }

echo ">> Go"
gen -g go -o "$out/go" \
  --additional-properties=packageName=letsseal,isGoSubmodule=false,structPrefix=true,enumClassPrefix=true

echo ">> Java"   # okhttp-gson runs on Java 8; swap library=native under a JDK 11+ / gen 7.x
gen -g java -o "$out/java" \
  --additional-properties=library=okhttp-gson,groupId=org.letsseal,artifactId=letsseal-sdk,invokerPackage=org.letsseal.client,apiPackage=org.letsseal.client.api,modelPackage=org.letsseal.client.model,hideGenerationTimestamp=true,licenseName=Apache-2.0,licenseUrl=https://www.apache.org/licenses/LICENSE-2.0

echo ">> PHP"
gen -g php -o "$out/php" \
  --additional-properties=invokerPackage=LetsSeal\\Client,packageName=letsseal-sdk,licenseName=Apache-2.0

echo ">> Ruby"
gen -g ruby -o "$out/ruby" \
  --additional-properties=gemName=letsseal,moduleName=LetsSeal,gemHomepage=https://letsseal.org,gemLicense=Apache-2.0

echo ">> C#"    # csharp-netcore is the modern generator on 5.x; -> -g csharp + net8.0 on 7.x
gen -g csharp-netcore -o "$out/csharp" \
  --additional-properties=library=httpclient,packageName=LetsSeal.Client,targetFramework=net5.0,licenseId=Apache-2.0

if [ -f "$out/php/composer.json" ]; then
  python3 - "$out/php/composer.json" <<'PY'
import json, sys
p = sys.argv[1]
d = json.load(open(p))
d["license"] = "Apache-2.0"
json.dump(d, open(p, "w"), indent=4)
open(p, "a").write("\n")
PY
fi

echo "done. Generated clients in $out/{go,java,php,ruby,csharp}"
echo "Note: Kotlin (kotlin), Rust (rust), Swift (swift5) generators are also available"
echo "      from the same spec if needed — add a gen line above."
