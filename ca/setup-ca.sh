#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="${LETSSEAL_CA_DIR:-$HERE/out}"
CA_POLICY_EPOCH="${LETSSEAL_CA_POLICY_EPOCH:-1}"
case "$CA_POLICY_EPOCH" in
  1) CA_CURVE=prime256v1; CA_DIGEST=-sha256; CA_NAME_SUFFIX="" ;;
  2) CA_CURVE=secp384r1; CA_DIGEST=-sha384; CA_NAME_SUFFIX=" (Epoch 2)" ;;
  *) echo "Unsupported CA policy epoch" >&2; exit 1 ;;
esac
EPOCH_FILE="$OUT/ca-policy-epoch"
DAYS_ROOT=7300      # 20y
DAYS_INT=3650       # 10y
DAYS_ORG=1825       # 5y
if [[ -z "${LETSSEAL_P12_PASS:-}" ]]; then
  echo "ERROR: LETSSEAL_P12_PASS must be set (it protects the org signing keys). Refusing to use a default." >&2
  exit 1
fi
P12_PASS="$LETSSEAL_P12_PASS"

_serial() {
  printf '0x00%s' "$(openssl rand -hex 15)"
}

_require_ca_curve() {
  local detail
  detail="$(openssl ec -pubin -check -text -noout 2>/dev/null)" &&
    [[ "$detail"$'\n' == *$'\n'"ASN1 OID: $CA_CURVE"$'\n'* ]] || {
    if [[ "$CA_POLICY_EPOCH" == 2 ]]; then
      echo "Policy epoch 2 requires a valid P-384 key" >&2
    else
      echo "Policy epoch 1 requires a valid prime256v1 key" >&2
    fi
    return 1
  }
}

_check_ca_epoch() {
  if [[ -e "$EPOCH_FILE" || -L "$EPOCH_FILE" ]]; then
    [[ -f "$EPOCH_FILE" && ! -L "$EPOCH_FILE" && "$(< "$EPOCH_FILE")" == "$CA_POLICY_EPOCH" ]] || {
      echo "CA directory does not match the configured policy epoch" >&2
      return 1
    }
  elif [[ "$CA_POLICY_EPOCH" == 2 ]]; then
    echo "CA directory has no epoch 2 marker" >&2
    return 1
  fi
  openssl x509 -in "$OUT/root-ca.crt" -pubkey -noout | _require_ca_curve
  if [[ "$CA_POLICY_EPOCH" == 2 ]]; then
    openssl x509 -in "$OUT/intermediate.crt" -pubkey -noout | _require_ca_curve
    openssl verify -CAfile "$OUT/root-ca.crt" "$OUT/intermediate.crt" >/dev/null
  fi
}

init_ca() {
  if [[ "$CA_POLICY_EPOCH" == 2 ]]; then
    if [[ -z "${LETSSEAL_CA_DIR:-}" ]]; then
      echo "Epoch 2 requires LETSSEAL_CA_DIR to name a new directory" >&2
      exit 1
    fi
    mkdir -m 700 -- "$OUT"
    printf '2\n' > "$EPOCH_FILE"
  else
    mkdir -p "$OUT"
    if [[ -e "$EPOCH_FILE" || -L "$EPOCH_FILE" ]]; then
      echo "CA directory already has an epoch marker" >&2
      exit 1
    fi
  fi
  if [[ -f "$OUT/root-ca.crt" ]]; then
    echo "Root CA already exists at $OUT/root-ca.crt — refusing to overwrite." >&2
    exit 1
  fi

  echo "==> Root CA"
  openssl ecparam -name "$CA_CURVE" -genkey -noout -out "$OUT/root-ca.key"
  openssl req -x509 -new -nodes -key "$OUT/root-ca.key" "$CA_DIGEST" -days "$DAYS_ROOT" \
    -out "$OUT/root-ca.crt" \
    -subj "/CN=Let's Seal Root CA$CA_NAME_SUFFIX/O=Let's Seal/C=GB" \
    -addext "basicConstraints=critical,CA:TRUE" \
    -addext "keyUsage=critical,keyCertSign,cRLSign"

  echo "==> Intermediate CA"
  openssl ecparam -name "$CA_CURVE" -genkey -noout -out "$OUT/intermediate.key"
  openssl req -new -key "$OUT/intermediate.key" \
    -out "$OUT/intermediate.csr" \
    -subj "/CN=Let's Seal Intermediate CA$CA_NAME_SUFFIX/O=Let's Seal/C=GB"
  openssl x509 -req -in "$OUT/intermediate.csr" \
    -CA "$OUT/root-ca.crt" -CAkey "$OUT/root-ca.key" -set_serial "$(_serial)" \
    -out "$OUT/intermediate.crt" -days "$DAYS_INT" "$CA_DIGEST" \
    -extfile <(printf "basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n")

  cat "$OUT/intermediate.crt" "$OUT/root-ca.crt" > "$OUT/chain.pem"
  rm -f "$OUT/intermediate.csr"
  echo "==> Done. Chain at $OUT/chain.pem"
  echo "    Keep root-ca.key OFFLINE. The service only needs the intermediate + org certs."
}

_reject_dn_meta() {
  case "$1" in
    *"/"*|*$'\n'*|*$'\r'*) echo "refusing subject with DN metacharacter" >&2 ; exit 1 ;;
  esac
}

_profile_ext() {
  case "$1" in
    document) printf "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,nonRepudiation\nextendedKeyUsage=1.3.6.1.5.5.7.3.4\n" ;;         # doc signing (emailProtection EKU)
    code)     printf "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=codeSigning\n" ;;                                # code / firmware signing
    data)     printf "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,nonRepudiation\n" ;;                                               # general data attestation
    identity) printf "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,nonRepudiation\nextendedKeyUsage=1.3.6.1.5.5.7.3.4,codeSigning\n" ;;  # OIDC-verified person identity (email + code)
    *) return 1 ;;
  esac
}

sign_csr() {
  local id="$1" csr="$2" profile="${3:-document}" cn="${4:-$1}" subdir="${5:-certs}"
  [[ -f "$OUT/intermediate.crt" ]] || { echo "No intermediate CA. Run 'init' first." >&2 ; exit 1 ; }
  if [[ "$CA_POLICY_EPOCH" == 2 ]]; then
    openssl req -in "$csr" -pubkey -noout | _require_ca_curve
  fi
  _reject_dn_meta "$cn"
  local ext ; ext="$(_profile_ext "$profile")" || { echo "unknown profile: $profile (document|code|data)" >&2 ; exit 1 ; }
  local dir="$OUT/$subdir/$id" ; mkdir -p "$dir"
  echo "==> Signing CSR '$id' (profile: $profile, pinned CN: $cn)"
  openssl x509 -req -in "$csr" -subj "/CN=$cn/O=Let's Seal/C=GB" \
    -CA "$OUT/intermediate.crt" -CAkey "$OUT/intermediate.key" -set_serial "$(_serial)" \
    -out "$dir/signing.crt" -days "$DAYS_ORG" "$CA_DIGEST" \
    -extfile <(printf "%s" "$ext")
  echo "==> Wrote $dir/signing.crt"
}

issue_cert() {
  local id="$1" subject="$2" profile="${3:-document}" subdir="${4:-certs}" base="${5:-signing}" san="${6:-}"
  [[ -f "$OUT/intermediate.crt" ]] || { echo "No intermediate CA. Run 'init' first." >&2 ; exit 1 ; }
  _reject_dn_meta "$subject"
  local ext ; ext="$(_profile_ext "$profile")" || { echo "unknown profile: $profile (document|code|data)" >&2 ; exit 1 ; }
  [[ -n "$san" ]] && ext="${ext}"$'\n'"subjectAltName=${san}"
  local dir="$OUT/$subdir/$id" ; mkdir -p "$dir"
  echo "==> Signing cert for '$subject' (id: $id, profile: $profile, file: $base.p12)"
  if [[ -f "$dir/$base.key" ]]; then
    if [[ "$CA_POLICY_EPOCH" == 2 ]]; then
      openssl pkey -in "$dir/$base.key" -pubout | _require_ca_curve
    fi
    echo "    (reusing existing key $dir/$base.key)"
  else
    openssl ecparam -name "$CA_CURVE" -genkey -noout -out "$dir/$base.key"
  fi
  openssl req -new -utf8 -key "$dir/$base.key" -out "$dir/$base.csr" -subj "/CN=$subject/O=$subject/C=GB"
  openssl x509 -req -in "$dir/$base.csr" \
    -CA "$OUT/intermediate.crt" -CAkey "$OUT/intermediate.key" -set_serial "$(_serial)" \
    -out "$dir/$base.crt" -days "$DAYS_ORG" "$CA_DIGEST" \
    -extfile <(printf "%s" "$ext")
  openssl pkcs12 -export -out "$dir/$base.p12" \
    -inkey "$dir/$base.key" -in "$dir/$base.crt" \
    -certfile "$OUT/chain.pem" -passout "pass:$P12_PASS"
  rm -f "$dir/$base.csr"
  echo "==> Wrote $dir/$base.p12  (password: \$LETSSEAL_P12_PASS)"
}

identity_init() {
  [[ -f "$OUT/root-ca.crt" ]] || { echo "No root CA. Run 'init' first." >&2 ; exit 1 ; }
  if [[ -f "$OUT/identity-ca.crt" ]]; then
    echo "Identity intermediate already exists at $OUT/identity-ca.crt — refusing to overwrite." >&2
    exit 1
  fi
  echo "==> Identity intermediate CA"
  openssl ecparam -name "$CA_CURVE" -genkey -noout -out "$OUT/identity-ca.key"
  openssl req -new -key "$OUT/identity-ca.key" \
    -out "$OUT/identity-ca.csr" \
    -subj "/CN=Let's Seal Identity CA$CA_NAME_SUFFIX/O=Let's Seal/C=GB"
  openssl x509 -req -in "$OUT/identity-ca.csr" \
    -CA "$OUT/root-ca.crt" -CAkey "$OUT/root-ca.key" -set_serial "$(_serial)" \
    -out "$OUT/identity-ca.crt" -days "$DAYS_INT" "$CA_DIGEST" \
    -extfile <(printf "basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nextendedKeyUsage=1.3.6.1.5.5.7.3.4,codeSigning\n")
  cat "$OUT/identity-ca.crt" "$OUT/root-ca.crt" > "$OUT/identity-chain.pem"
  local dir="$OUT/certs/_identity" ; mkdir -p "$dir"
  openssl pkcs12 -export -out "$dir/issuer.p12" \
    -inkey "$OUT/identity-ca.key" -in "$OUT/identity-ca.crt" \
    -certfile "$OUT/root-ca.crt" -passout "pass:$P12_PASS"
  rm -f "$OUT/identity-ca.csr"
  echo "==> Wrote $OUT/identity-ca.crt and $dir/issuer.p12"
  echo "    Keep root-ca.key OFFLINE. The service loads issuer.p12 to mint short-lived identity leaves."
}

issue_org() { issue_cert "$1" "$2" document orgs signing "URI:https://letsseal.org/o/$1" ; }

reissue_org() {
  local slug="$1" legal="$2" domain="${3:-}"
  local san="URI:https://letsseal.org/o/$slug"
  if [[ -n "$domain" ]]; then
    case "$domain" in
      *[!a-z0-9.-]*|.*|*.) echo "refusing invalid domain SAN: $domain" >&2 ; exit 1 ;;
    esac
    san="${san},DNS:${domain}"
  fi
  issue_cert "$slug" "$legal" document orgs signing "$san"
}

issue_org_code() { issue_cert "$1" "$2" code orgs signing-code "URI:https://letsseal.org/o/$1" ; }

REVOKED="$OUT/revoked.json"
_UNCONDITIONAL_REASONS="key_compromise ca_compromise unspecified"
_TIME_BOUNDED_REASONS="superseded cessation_of_operation affiliation_changed privilege_withdrawn"
_REASONS="$_UNCONDITIONAL_REASONS $_TIME_BOUNDED_REASONS"

revoke_cert() {
  local cert="$1" reason="$2" note="${3:-}"
  [[ -f "$cert" ]] || { echo "No certificate at $cert" >&2 ; exit 1 ; }
  case " $_REASONS " in
    *" $reason "*) ;;
    *) echo "Unknown reason '$reason'. One of: $_REASONS" >&2 ; exit 1 ;;
  esac

  local serial subject now
  serial="$(openssl x509 -in "$cert" -noout -serial | cut -d= -f2 | tr 'A-Z' 'a-z')"
  subject="$(openssl x509 -in "$cert" -noout -subject | sed 's/^subject=//')"
  now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

  mkdir -p "$OUT"
  [[ -f "$REVOKED" ]] || printf '{"version":1,"revoked":[]}\n' > "$REVOKED"

  SERIAL="$serial" SUBJECT="$subject" REASON="$reason" NOTE="$note" NOW="$now" \
  python3 - "$REVOKED" <<'PYEOF'
import json, os, sys
path = sys.argv[1]
with open(path) as f:
    doc = json.load(f)
serial = os.environ["SERIAL"]
doc.setdefault("revoked", [])
doc["revoked"] = [e for e in doc["revoked"] if str(e.get("serial", "")).lower() != serial]
doc["revoked"].append({
    "serial": serial,
    "subject": os.environ["SUBJECT"],
    "reason": os.environ["REASON"],
    "revoked_at": os.environ["NOW"],
    "note": os.environ["NOTE"],
})
doc["revoked"].sort(key=lambda e: e["revoked_at"])
doc["version"] = 1
doc["updated_at"] = os.environ["NOW"]
with open(path, "w") as f:
    json.dump(doc, f, indent=2, sort_keys=True)
    f.write("\n")
PYEOF

  echo "==> Revoked $subject"
  echo "    serial  $serial"
  echo "    reason  $reason"
  echo "    listed in $REVOKED (published at /revocations.json)"
  case " $_UNCONDITIONAL_REASONS " in
    *" $reason "*)
      echo "    NOTE: EVERY seal under this certificate is now untrusted, whatever its date." ;;
    *)
      echo "    NOTE: seals provably made before now (confirmed anchor) stay trusted." ;;
  esac
}

unrevoke_cert() {
  local cert="$1"
  [[ -f "$cert" ]] || { echo "No certificate at $cert" >&2 ; exit 1 ; }
  [[ -f "$REVOKED" ]] || { echo "Nothing is revoked." >&2 ; exit 1 ; }
  local serial
  serial="$(openssl x509 -in "$cert" -noout -serial | cut -d= -f2 | tr 'A-Z' 'a-z')"
  SERIAL="$serial" python3 - "$REVOKED" <<'PYEOF'
import json, os, sys
path = sys.argv[1]
with open(path) as f:
    doc = json.load(f)
before = len(doc.get("revoked", []))
doc["revoked"] = [e for e in doc.get("revoked", []) if str(e.get("serial", "")).lower() != os.environ["SERIAL"]]
with open(path, "w") as f:
    json.dump(doc, f, indent=2, sort_keys=True)
    f.write("\n")
print("    removed %d entry/entries" % (before - len(doc["revoked"])))
PYEOF
  echo "==> Un-revoked serial $serial"
}

list_revoked() {
  [[ -f "$REVOKED" ]] || { echo "Nothing revoked yet." ; return ; }
  REVOKED="$REVOKED" python3 - <<'PYEOF'
import json, os
doc = json.load(open(os.environ["REVOKED"]))
rows = doc.get("revoked", [])
if not rows:
    print("Nothing revoked yet.")
else:
    for e in rows:
        print("%s  %-24s %s  %s" % (e["revoked_at"], e["reason"], e["serial"], e.get("subject", "")))
PYEOF
}

cmd="${1:-}"
case "$cmd" in
  identity-init|org|reissue-org|org-code|cert|sign-csr) _check_ca_epoch ;;
esac
case "$cmd" in
  init)         init_ca ;;
  identity-init) identity_init ;;
  org)       issue_org "${2:?slug required}" "${3:?legal name required}" ;;
  reissue-org) reissue_org "${2:?slug required}" "${3:?legal name required}" "${4:-}" ;;
  org-code)  issue_org_code "${2:?slug required}" "${3:?legal name required}" ;;
  cert)      issue_cert "${2:?id required}" "${3:?subject required}" "${4:-document}" certs ;;
  sign-csr)  sign_csr "${2:?id required}" "${3:?csr path required}" "${4:-document}" "${5:-$2}" certs ;;
  revoke)    revoke_cert "${2:?certificate path required}" "${3:?reason required}" "${4:-}" ;;
  unrevoke)  unrevoke_cert "${2:?certificate path required}" ;;
  revoked)   list_revoked ;;
  *) echo "Usage: $0 init | identity-init | org <slug> \"Legal Name\" | reissue-org <slug> \"Legal Name\" [verified-domain] | org-code <slug> \"Legal Name\" | cert <id> \"<subject>\" <document|code|data> | sign-csr <id> <csr> <profile> [pinned-cn] | revoke <cert-path> <reason> [note] | unrevoke <cert-path> | revoked" >&2 ; exit 1 ;;
esac
