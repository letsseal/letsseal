use base64::Engine;
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{exit, Command};

mod oci;

fn die(msg: &str) -> ! {
    eprintln!("error: {msg}");
    exit(1);
}

fn flag(name: &str) -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    args.iter().position(|a| a == &format!("--{name}")).and_then(|i| args.get(i + 1).cloned())
}

fn has_flag(name: &str) -> bool {
    std::env::args().any(|a| a == format!("--{name}"))
}

fn env_or(flag_name: &str, env_name: &str, default: &str) -> String {
    flag(flag_name).or_else(|| std::env::var(env_name).ok()).unwrap_or_else(|| default.to_string())
}

fn assert_secure(url: &str, what: &str) -> String {
    let lower = url.to_ascii_lowercase();
    let is_local = lower.starts_with("http://localhost")
        || lower.starts_with("http://127.0.0.1")
        || lower.starts_with("http://[::1]");
    if lower.starts_with("http://") && !is_local {
        die(&format!("{what} must use https:// for a remote host (got {url}); plaintext lets a network attacker forge the result."));
    }
    url.to_string()
}

fn api() -> String { assert_secure(&env_or("api", "SEALBOT_API", "http://127.0.0.1:8081"), "signing service (--api / SEALBOT_API)") }
fn app() -> String { assert_secure(&env_or("app", "SEALBOT_APP", "http://localhost:3000"), "hosted app (--app / SEALBOT_APP)") }
fn token() -> String { env_or("token", "SEALBOT_TOKEN", "") }

fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    hex::encode(h.finalize())
}

fn read(path: &str) -> Vec<u8> {
    std::fs::read(path).unwrap_or_else(|_| die(&format!("cannot read {path}")))
}

fn basename(path: &str) -> String {
    Path::new(path).file_name().and_then(|s| s.to_str()).unwrap_or(path).to_string()
}

fn b64_decode(s: &str) -> Option<Vec<u8>> {
    base64::engine::general_purpose::STANDARD.decode(s).ok()
}

fn req_post(url: &str, auth: bool) -> ureq::Request {
    let r = ureq::post(url);
    let t = token();
    if auth && !t.is_empty() { r.set("Authorization", &format!("Bearer {t}")) } else { r }
}

fn post_json(url: &str, body: serde_json::Value, auth: bool) -> Result<serde_json::Value, String> {
    match req_post(url, auth).send_json(body) {
        Ok(resp) => resp.into_json().map_err(|e| e.to_string()),
        Err(ureq::Error::Status(code, resp)) => Err(format!("{code} {}", resp.into_string().unwrap_or_default())),
        Err(e) => Err(e.to_string()),
    }
}

fn post_multipart(url: &str, fields: &[(&str, &str)], filename: &str, bytes: &[u8], auth: bool) -> Result<ureq::Response, String> {
    fn hsafe(s: &str) -> String { s.chars().filter(|c| !matches!(c, '"' | '\r' | '\n')).collect() }
    let boundary = "----letssealFormBoundary8x2f9q";
    let mut body: Vec<u8> = Vec::new();
    for (k, v) in fields {
        body.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{}\"\r\n\r\n{}\r\n", hsafe(k), hsafe(v)).as_bytes());
    }
    body.extend_from_slice(format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{}\"\r\nContent-Type: application/octet-stream\r\n\r\n", hsafe(filename)
    ).as_bytes());
    body.extend_from_slice(bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    let ct = format!("multipart/form-data; boundary={boundary}");
    match req_post(url, auth).set("Content-Type", &ct).send_bytes(&body) {
        Ok(resp) => Ok(resp),
        Err(ureq::Error::Status(code, resp)) => Err(format!("{code} {}", resp.into_string().unwrap_or_default())),
        Err(e) => Err(e.to_string()),
    }
}

fn post_multipart_files(url: &str, files: &[(&str, &str, &[u8])], auth: bool) -> Result<ureq::Response, String> {
    let boundary = "----letssealFormBoundary8x2f9q";
    let mut body: Vec<u8> = Vec::new();
    for (field, filename, bytes) in files {
        body.extend_from_slice(format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"{field}\"; filename=\"{filename}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
        ).as_bytes());
        body.extend_from_slice(bytes);
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    let ct = format!("multipart/form-data; boundary={boundary}");
    match req_post(url, auth).set("Content-Type", &ct).send_bytes(&body) {
        Ok(resp) => Ok(resp),
        Err(ureq::Error::Status(code, resp)) => Err(format!("{code} {}", resp.into_string().unwrap_or_default())),
        Err(e) => Err(e.to_string()),
    }
}

fn get_bytes(url: &str) -> Result<Vec<u8>, String> {
    match ureq::get(url).call() {
        Ok(resp) => {
            let mut b = Vec::new();
            resp.into_reader().read_to_end(&mut b).map_err(|e| e.to_string())?;
            Ok(b)
        }
        Err(ureq::Error::Status(code, _)) => Err(format!("{code}")),
        Err(e) => Err(e.to_string()),
    }
}

fn s(v: &serde_json::Value, k: &str) -> String {
    v.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string()
}

fn app_anchor(digest: &str, label: &str) -> Result<serde_json::Value, String> {
    post_json(&format!("{}/api/anchor", app()), serde_json::json!({ "sha256": digest, "label": label }), false)
}

fn anchor(file: &str, force_publish: bool) {
    let bytes = read(file);
    let digest = sha256_hex(&bytes);
    let ots_path = format!("{file}.ots");
    let publish = force_publish || has_flag("publish");

    if publish {
        let r = app_anchor(&digest, &basename(file)).unwrap_or_else(|e| die(&format!("publish failed: {e}")));
        let got_ots = match get_bytes(&format!("{}/api/anchor/{digest}", app())) {
            Ok(b) => std::fs::write(&ots_path, b).is_ok(),
            Err(_) => false,
        };
        let already = r.get("existing").and_then(|x| x.as_bool()).unwrap_or(false);
        println!("anchored  {file}  (published)");
        println!("  sha256  {digest}  (file itself was NOT uploaded)");
        println!("  status  {}{}", s(&r, "state"), if already { " (already on record)" } else { "" });
        println!("  page    {}{}", app(), s(&r, "proof"));
        if got_ots { println!("  proof   {ots_path}  (verify anytime with: ots verify {})", basename(file)); }
        return;
    }

    let r = post_json(&format!("{}/anchor/hash", api()), serde_json::json!({ "sha256": digest }), true)
        .unwrap_or_else(|e| die(&format!("anchor failed: {e}")));
    let status = r.get("status").cloned().unwrap_or_default();
    let ots = b64_decode(&s(&r, "ots_b64")).unwrap_or_else(|| die("bad .ots from server"));
    std::fs::write(&ots_path, ots).unwrap_or_else(|_| die("cannot write .ots"));
    println!("anchored  {file}");
    println!("  sha256  {digest}  (file itself was NOT uploaded)");
    println!("  status  {}", s(&status, "state"));
    if let Some(b) = status.get("bitcoin_block").and_then(|x| x.as_i64()) { println!("  block   {b}"); }
    println!("  proof   {ots_path}  (verify anytime with: ots verify {})", basename(file));
    println!("  tip     add --publish for a shareable public proof page");
}

fn notarize(file: &str) {
    eprintln!("note: 'notarize' is now 'anchor --publish' — running that.");
    anchor(file, true);
}

fn upgrade_ots(ots_path: &str) -> Result<serde_json::Value, String> {
    let ots = read(ots_path);
    let b64 = base64::engine::general_purpose::STANDARD.encode(ots);
    let r = post_json(&format!("{}/anchor/upgrade", api()), serde_json::json!({ "ots_b64": b64 }), true)?;
    if let Some(bytes) = b64_decode(&s(&r, "ots_b64")) {
        std::fs::write(ots_path, bytes).ok();
    }
    Ok(r.get("status").cloned().unwrap_or_default())
}

fn is_pdf(bytes: &[u8]) -> bool {
    bytes.len() >= 5 && &bytes[..5] == b"%PDF-"
}

fn is_media(b: &[u8]) -> bool {
    b.len() >= 12
        && (b.starts_with(&[0xFF, 0xD8, 0xFF])
            || b.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
            || (&b[0..4] == b"RIFF" && &b[8..12] == b"WEBP")
            || &b[0..4] == b"II\x2a\x00" || &b[0..4] == b"MM\x00\x2a"
            || b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a")
            || &b[0..4] == b"fLaC"
            || &b[0..3] == b"ID3" || (b[0] == 0xFF && (b[1] & 0xE0) == 0xE0)
            || &b[4..8] == b"ftyp")
}

fn is_xml(b: &[u8]) -> bool {
    let mut i = if b.len() >= 3 && b[0] == 0xEF && b[1] == 0xBB && b[2] == 0xBF { 3 } else { 0 };
    while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\n' | b'\r') { i += 1; }
    i < b.len() && b[i] == b'<'
}

fn is_smime(b: &[u8]) -> bool {
    let head = String::from_utf8_lossy(&b[..b.len().min(4096)]).to_ascii_lowercase();
    head.contains("multipart/signed") && head.contains("pkcs7-signature")
}

fn is_eml_name(file: &str) -> bool {
    let (_, ext) = stem_ext(file);
    ext == "eml" || ext == "mime"
}

fn stem_ext(file: &str) -> (String, String) {
    match file.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.contains('/') => (stem.to_string(), ext.to_lowercase()),
        _ => (file.to_string(), String::new()),
    }
}

fn show_sibling_anchor(file: &str) {
    let sib = format!("{file}.ots");
    if Path::new(&sib).exists() {
        if let Ok(status) = upgrade_ots(&sib) {
            let blk = status.get("bitcoin_block").and_then(|x| x.as_i64()).map(|b| format!(" (block {b})")).unwrap_or_default();
            println!("  anchor  {}{}", s(&status, "state"), blk);
        }
    }
}

fn verify(file: &str) {
    if file.ends_with(".ots") {
        let status = upgrade_ots(file).unwrap_or_else(|e| die(&format!("verify failed: {e}")));
        let state = s(&status, "state");
        println!("{} {file}", if state == "confirmed" { "confirmed" } else { "pending  " });
        if let Some(b) = status.get("bitcoin_block").and_then(|x| x.as_i64()) { println!("  block   {b}"); }
        return;
    }

    let bytes = read(file);
    let sig_path = format!("{file}.sig");
    let has_sig = Path::new(&sig_path).exists();
    let pem_path = format!("{file}.pem");
    let has_pem = Path::new(&pem_path).exists();

    if has_sig && has_pem {
        let fname = basename(file);
        let sname = basename(&sig_path);
        let pname = basename(&pem_path);
        let sig = read(&sig_path);
        let mut pem = read(&pem_path);
        let chain_path = format!("{file}.chain.pem");
        if Path::new(&chain_path).exists() { pem.extend_from_slice(&read(&chain_path)); }
        let resp = post_multipart_files(
            &format!("{}/verify/blob", api()),
            &[("file", &fname, &bytes), ("sig", &sname, &sig), ("cert", &pname, &pem)],
            true,
        ).unwrap_or_else(|e| die(&format!("verify failed: {e}")));
        let r: serde_json::Value = resp.into_json().unwrap_or_else(|_| die("bad response"));
        let sealed = r.get("sealed").and_then(|x| x.as_bool()).unwrap_or(false);
        let valid = r.get("valid").and_then(|x| x.as_bool()).unwrap_or(false);
        let trusted = r.get("trusted").and_then(|x| x.as_bool()).unwrap_or(false);
        if !sealed {
            println!("unsealed  {file}  (no artifact signature found)");
        } else {
            println!("{} {file}", if valid && trusted { "verified " } else { "TAMPERED " });
            println!("  signer  {}", s(&r, "signer").split(',').next().unwrap_or(""));
            println!("  valid   {valid}   trusted {trusted}   (cosign-compatible)");
            println!("  sha256  {}", s(&r, "sha256"));
        }
        show_sibling_anchor(file);
        if !(sealed && valid && trusted) { exit(2); }
        return;
    }

    if is_media(&bytes) && !has_sig {
        let resp = post_multipart(&format!("{}/verify/c2pa", api()), &[], &basename(file), &bytes, true)
            .unwrap_or_else(|e| die(&format!("verify failed: {e}")));
        let r: serde_json::Value = resp.into_json().unwrap_or_else(|_| die("bad response"));
        let sealed = r.get("sealed").and_then(|x| x.as_bool()).unwrap_or(false);
        let valid = r.get("valid").and_then(|x| x.as_bool()).unwrap_or(false);
        let trusted = r.get("trusted").and_then(|x| x.as_bool()).unwrap_or(false);
        if !sealed {
            println!("unsealed  {file}  (no Content Credentials found)");
        } else {
            println!("{} {file}", if valid && trusted { "verified " } else { "TAMPERED " });
            println!("  signer  {}", s(&r, "signer").split(',').next().unwrap_or(""));
            println!("  valid   {valid}   trusted {trusted}   (C2PA / Content Credentials)");
            println!("  sha256  {}", s(&r, "sha256"));
        }
        show_sibling_anchor(file);
        if !(sealed && valid && trusted) { exit(2); }
        return;
    }

    if is_xml(&bytes) && !has_sig {
        let resp = post_multipart(&format!("{}/verify/xml", api()), &[], &basename(file), &bytes, true)
            .unwrap_or_else(|e| die(&format!("verify failed: {e}")));
        let r: serde_json::Value = resp.into_json().unwrap_or_else(|_| die("bad response"));
        let sealed = r.get("sealed").and_then(|x| x.as_bool()).unwrap_or(false);
        let valid = r.get("valid").and_then(|x| x.as_bool()).unwrap_or(false);
        let trusted = r.get("trusted").and_then(|x| x.as_bool()).unwrap_or(false);
        if !sealed {
            println!("unsealed  {file}  (no XML signature found)");
        } else {
            println!("{} {file}", if valid && trusted { "verified " } else { "TAMPERED " });
            println!("  signer  {}", s(&r, "signer").split(',').next().unwrap_or(""));
            println!("  valid   {valid}   trusted {trusted}   (XML-DSig)");
            println!("  sha256  {}", s(&r, "sha256"));
        }
        show_sibling_anchor(file);
        if !(sealed && valid && trusted) { exit(2); }
        return;
    }

    if is_smime(&bytes) && !has_sig {
        let resp = post_multipart(&format!("{}/verify/smime", api()), &[], &basename(file), &bytes, true)
            .unwrap_or_else(|e| die(&format!("verify failed: {e}")));
        let r: serde_json::Value = resp.into_json().unwrap_or_else(|_| die("bad response"));
        let sealed = r.get("sealed").and_then(|x| x.as_bool()).unwrap_or(false);
        let valid = r.get("valid").and_then(|x| x.as_bool()).unwrap_or(false);
        let trusted = r.get("trusted").and_then(|x| x.as_bool()).unwrap_or(false);
        if !sealed {
            println!("unsealed  {file}  (no S/MIME signature found)");
        } else {
            println!("{} {file}", if valid && trusted { "verified " } else { "TAMPERED " });
            println!("  signer  {}", s(&r, "signer").split(',').next().unwrap_or(""));
            println!("  valid   {valid}   trusted {trusted}   (S/MIME)");
            println!("  sha256  {}", s(&r, "sha256"));
        }
        show_sibling_anchor(file);
        if !(sealed && valid && trusted) { exit(2); }
        return;
    }

    if has_sig || !is_pdf(&bytes) {
        if !has_sig {
            die(&format!("no seal: {file} is not a PDF and {sig_path} was not found"));
        }
        let sig = read(&sig_path);
        let fname = basename(file);
        let sname = basename(&sig_path);
        let resp = post_multipart_files(
            &format!("{}/verify/detached", api()),
            &[("file", &fname, &bytes), ("sig", &sname, &sig)],
            true,
        ).unwrap_or_else(|e| die(&format!("verify failed: {e}")));
        let r: serde_json::Value = resp.into_json().unwrap_or_else(|_| die("bad response"));
        let valid = r.get("valid").and_then(|x| x.as_bool()).unwrap_or(false);
        let trusted = r.get("trusted").and_then(|x| x.as_bool()).unwrap_or(false);
        println!("{} {file}", if valid && trusted { "verified " } else { "TAMPERED " });
        println!("  signer  {}", s(&r, "signer").split(',').next().unwrap_or(""));
        println!("  valid   {valid}   trusted {trusted}   (detached seal)");
        println!("  sha256  {}", s(&r, "sha256"));
        show_sibling_anchor(file);
        if !(valid && trusted) { exit(2); }
        return;
    }

    let resp = post_multipart(&format!("{}/verify", api()), &[], &basename(file), &bytes, true)
        .unwrap_or_else(|e| die(&format!("verify failed: {e}")));
    let r: serde_json::Value = resp.into_json().unwrap_or_else(|_| die("bad response"));
    let sealed = r.get("sealed").and_then(|x| x.as_bool()).unwrap_or(false);
    let intact = r.get("intact").and_then(|x| x.as_bool()).unwrap_or(false);
    let valid = r.get("valid").and_then(|x| x.as_bool()).unwrap_or(false);
    if !sealed {
        let reason = if s(&r, "reason").is_empty() { "no signature".to_string() } else { s(&r, "reason") };
        println!("unsealed  {file}  ({reason})");
    } else {
        println!("{} {file}", if intact && valid { "verified " } else { "TAMPERED " });
        println!("  signer  {}", s(&r, "signer").split(',').next().unwrap_or(""));
        println!("  intact  {intact}   valid {valid}   trusted {}", r.get("trusted").and_then(|x| x.as_bool()).unwrap_or(false));
        println!("  sha256  {}", s(&r, "sha256"));
    }
    show_sibling_anchor(file);
    if !(sealed && intact && valid) { exit(2); }
}

fn upgrade(file: &str) {
    eprintln!("note: 'upgrade' is now 'verify <file>.ots' — running that.");
    verify(file);
}

fn is_derived(name: &str) -> bool {
    let lower = name.to_lowercase();
    name.ends_with(".ots") || name.ends_with(".sig") || name.ends_with(".pem") || lower.contains(".sealed.")
}

fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
    let entries = match std::fs::read_dir(dir) { Ok(e) => e, Err(_) => return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') { continue; }
        let path = entry.path();
        if path.is_dir() { walk(&path, out); }
        else if path.is_file() && !is_derived(&name) { out.push(path); }
    }
}

fn process_one(path: &Path, mode: &str, org: &str) -> Result<(String, String, String), String> {
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let digest = sha256_hex(&bytes);
    let full = path.to_string_lossy().to_string();

    match mode {
        "seal" => {
            if is_pdf(&bytes) {
                let resp = post_multipart(&format!("{}/seal", api()), &[("org_slug", org), ("timestamp", "false")], &basename(&full), &bytes, true)?;
                let sha = resp.header("x-letsseal-sha256").unwrap_or("").to_string();
                let mut out_bytes = Vec::new();
                resp.into_reader().read_to_end(&mut out_bytes).ok();
                let stem = full.strip_suffix(".pdf").or_else(|| full.strip_suffix(".PDF")).unwrap_or(&full);
                let out = format!("{stem}.sealed.pdf");
                std::fs::write(&out, out_bytes).map_err(|e| e.to_string())?;
                Ok((if sha.is_empty() { digest } else { sha }, "sealed".into(), out))
            } else if is_media(&bytes) {
                let title = basename(&full);
                let resp = post_multipart(&format!("{}/seal/c2pa", api()),
                    &[("org_slug", org), ("title", title.as_str())], &title, &bytes, true)?;
                let sha = resp.header("x-letsseal-sha256").unwrap_or("").to_string();
                let mut out_bytes = Vec::new();
                resp.into_reader().read_to_end(&mut out_bytes).ok();
                let (stem, ext) = stem_ext(&full);
                let out = if ext.is_empty() { format!("{stem}.sealed") } else { format!("{stem}.sealed.{ext}") };
                std::fs::write(&out, out_bytes).map_err(|e| e.to_string())?;
                Ok((if sha.is_empty() { digest } else { sha }, "sealed".into(), out))
            } else if is_xml(&bytes) {
                let resp = post_multipart(&format!("{}/seal/xml", api()),
                    &[("org_slug", org)], &basename(&full), &bytes, true)?;
                let sha = resp.header("x-letsseal-sha256").unwrap_or("").to_string();
                let mut out_bytes = Vec::new();
                resp.into_reader().read_to_end(&mut out_bytes).ok();
                let (stem, _) = stem_ext(&full);
                let out = format!("{stem}.sealed.xml");
                std::fs::write(&out, out_bytes).map_err(|e| e.to_string())?;
                Ok((if sha.is_empty() { digest } else { sha }, "sealed".into(), out))
            } else if is_eml_name(&full) {
                let resp = post_multipart(&format!("{}/seal/smime", api()),
                    &[("org_slug", org)], &basename(&full), &bytes, true)?;
                let sha = resp.header("x-letsseal-sha256").unwrap_or("").to_string();
                let mut out_bytes = Vec::new();
                resp.into_reader().read_to_end(&mut out_bytes).ok();
                let (stem, _) = stem_ext(&full);
                let out = format!("{stem}.sealed.eml");
                std::fs::write(&out, out_bytes).map_err(|e| e.to_string())?;
                Ok((if sha.is_empty() { digest } else { sha }, "sealed".into(), out))
            } else {
                let r = post_json(&format!("{}/seal/detached", api()),
                    serde_json::json!({ "sha256": digest, "org_slug": org }), true)?;
                let sig = b64_decode(&s(&r, "sig_b64")).ok_or("bad signature from server")?;
                let out = format!("{full}.sig");
                std::fs::write(&out, sig).map_err(|e| e.to_string())?;
                Ok((digest, "sealed".into(), out))
            }
        }
        "publish" => {
            let r = app_anchor(&digest, &basename(&full))?;
            Ok((digest, s(&r, "state"), format!("{}{}", app(), s(&r, "proof"))))
        }
        _ => {
            let r = post_json(&format!("{}/anchor/hash", api()), serde_json::json!({ "sha256": digest }), true)?;
            let status = r.get("status").cloned().unwrap_or_default();
            let ots_path = format!("{full}.ots");
            if let Some(b) = b64_decode(&s(&r, "ots_b64")) {
                std::fs::write(&ots_path, b).map_err(|e| e.to_string())?;
            }
            Ok((digest, s(&status, "state"), ots_path))
        }
    }
}

fn append_manifest(path: &str, entry: &serde_json::Value) {
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{entry}");
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn watch(dir: &str) {
    let mut mode = flag("mode").unwrap_or_else(|| "anchor".into());
    if mode == "notarize" { mode = "publish".into(); }
    if !["anchor", "publish", "seal"].contains(&mode.as_str()) {
        die(&format!("unknown --mode '{mode}' (anchor|publish|seal)"));
    }
    let org = flag("org").unwrap_or_default();
    if mode == "seal" && org.is_empty() { die("seal mode needs --org <slug>"); }
    let interval = flag("interval").and_then(|s| s.parse::<u64>().ok()).unwrap_or(15).max(1);
    let once = has_flag("once");
    let state_path = flag("state").unwrap_or_else(|| format!("{dir}/.sealbot-state.json"));
    let manifest_path = flag("manifest").unwrap_or_else(|| format!("{dir}/.sealbot-manifest.jsonl"));

    let mut state: serde_json::Value = std::fs::read_to_string(&state_path).ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .filter(|v: &serde_json::Value| v.is_object())
        .unwrap_or_else(|| serde_json::json!({}));

    let org_note = if org.is_empty() { String::new() } else { format!("  org {org}") };
    println!("watching {dir}");
    println!("  mode {mode}{org_note}   every {interval}s   {}", if once { "(single pass)" } else { "(Ctrl-C to stop)" });

    let mut total_new = 0u64;
    loop {
        let mut files = Vec::new();
        walk(Path::new(dir), &mut files);
        let (mut fresh, mut unchanged, mut failed) = (0u64, 0u64, 0u64);
        for path in &files {
            let rel = path.strip_prefix(dir).unwrap_or(path).to_string_lossy().to_string();
            let meta = match std::fs::metadata(path) { Ok(m) => m, Err(_) => continue };
            let size = meta.len();
            let mtime = meta.modified().ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64).unwrap_or(0);
            if let Some(prev) = state.get(&rel) {
                if prev.get("size").and_then(|x| x.as_u64()) == Some(size)
                    && prev.get("mtime").and_then(|x| x.as_u64()) == Some(mtime) {
                    unchanged += 1;
                    continue;
                }
            }
            match process_one(path, &mode, &org) {
                Ok((sha, st, proof)) => {
                    let entry = serde_json::json!({ "ts": now_ms(), "file": rel, "sha256": sha, "mode": mode, "state": st, "proof": proof });
                    let mut stored = entry.clone();
                    stored["size"] = size.into();
                    stored["mtime"] = mtime.into();
                    state[rel.clone()] = stored;
                    append_manifest(&manifest_path, &entry);
                    println!("  + {rel}  → {st}  {proof}");
                    fresh += 1;
                }
                Err(e) if e == "not a PDF" => { unchanged += 1; }
                Err(e) => { eprintln!("  ! {rel}: {e}"); failed += 1; }
            }
        }
        std::fs::write(&state_path, serde_json::to_string_pretty(&state).unwrap_or_default()).ok();
        total_new += fresh;
        if fresh > 0 || failed > 0 {
            let fail_note = if failed > 0 { format!(", {failed} failed") } else { String::new() };
            println!("scan: +{fresh} new, {unchanged} unchanged{fail_note} ({} files)", files.len());
        }
        if once { break; }
        std::thread::sleep(std::time::Duration::from_secs(interval));
    }
    println!("done — {total_new} file(s) {} this run.", if mode == "seal" { "sealed" } else { "anchored" });
}

fn seal(file: &str) {
    let org = flag("org").unwrap_or_else(|| die("usage: sealbot seal <file> --org <slug>"));
    let bytes = read(file);

    if is_media(&bytes) {
        let title = basename(file);
        let resp = post_multipart(&format!("{}/seal/c2pa", api()),
            &[("org_slug", org.as_str()), ("title", title.as_str())], &title, &bytes, true)
            .unwrap_or_else(|e| die(&format!("seal failed: {e}")));
        let cn = resp.header("x-letsseal-cert-cn").unwrap_or("").to_string();
        let sha = resp.header("x-letsseal-sha256").unwrap_or("").to_string();
        let mut out_bytes = Vec::new();
        resp.into_reader().read_to_end(&mut out_bytes).ok();
        let (stem, ext) = stem_ext(file);
        let out = if ext.is_empty() { format!("{stem}.sealed") } else { format!("{stem}.sealed.{ext}") };
        std::fs::write(&out, out_bytes).unwrap_or_else(|_| die("cannot write signed image"));
        println!("sealed   {out}  (C2PA / Content Credentials)");
        println!("  by     {cn}");
        println!("  sha256 {sha}");
        println!("  verify sealbot verify {out}   (or any C2PA-aware tool)");
        return;
    }

    if is_xml(&bytes) {
        let resp = post_multipart(&format!("{}/seal/xml", api()),
            &[("org_slug", org.as_str())], &basename(file), &bytes, true)
            .unwrap_or_else(|e| die(&format!("seal failed: {e}")));
        let cn = resp.header("x-letsseal-cert-cn").unwrap_or("").to_string();
        let sha = resp.header("x-letsseal-sha256").unwrap_or("").to_string();
        let mut out_bytes = Vec::new();
        resp.into_reader().read_to_end(&mut out_bytes).ok();
        let (stem, _) = stem_ext(file);
        let out = format!("{stem}.sealed.xml");
        std::fs::write(&out, out_bytes).unwrap_or_else(|_| die("cannot write signed xml"));
        println!("sealed   {out}  (XML-DSig)");
        println!("  by     {cn}");
        println!("  sha256 {sha}");
        println!("  verify sealbot verify {out}   (or any XML Signature tool)");
        return;
    }

    if is_eml_name(file) {
        let resp = post_multipart(&format!("{}/seal/smime", api()),
            &[("org_slug", org.as_str())], &basename(file), &bytes, true)
            .unwrap_or_else(|e| die(&format!("seal failed: {e}")));
        let cn = resp.header("x-letsseal-cert-cn").unwrap_or("").to_string();
        let sha = resp.header("x-letsseal-sha256").unwrap_or("").to_string();
        let mut out_bytes = Vec::new();
        resp.into_reader().read_to_end(&mut out_bytes).ok();
        let (stem, _) = stem_ext(file);
        let out = format!("{stem}.sealed.eml");
        std::fs::write(&out, out_bytes).unwrap_or_else(|_| die("cannot write signed message"));
        println!("sealed   {out}  (S/MIME)");
        println!("  by     {cn}");
        println!("  sha256 {sha}");
        println!("  verify sealbot verify {out}   (or openssl smime -verify -in {out} -CAfile letsseal-root.crt)");
        return;
    }

    if !is_pdf(&bytes) {
        let digest = sha256_hex(&bytes);
        let r = post_json(&format!("{}/seal/detached", api()),
            serde_json::json!({ "sha256": digest, "org_slug": org }), true)
            .unwrap_or_else(|e| die(&format!("seal failed: {e}")));
        let sig = b64_decode(&s(&r, "sig_b64")).unwrap_or_else(|| die("bad signature from server"));
        let out = format!("{file}.sig");
        std::fs::write(&out, sig).unwrap_or_else(|_| die("cannot write .sig"));
        println!("sealed   {file}  (detached)");
        println!("  by     {}", s(&r, "cert_cn"));
        println!("  sha256 {digest}  (file itself was NOT uploaded)");
        println!("  sig    {out}");
        println!("  verify openssl cms -verify -inform DER -in {out} -content {file} -binary -CAfile letsseal-root.crt");
        return;
    }

    let resp = post_multipart(&format!("{}/seal", api()), &[("org_slug", org.as_str()), ("timestamp", "false")], &basename(file), &bytes, true)
        .unwrap_or_else(|e| die(&format!("seal failed: {e}")));
    let cn = resp.header("x-letsseal-cert-cn").unwrap_or("").to_string();
    let sha = resp.header("x-letsseal-sha256").unwrap_or("").to_string();
    let mut out_bytes = Vec::new();
    resp.into_reader().read_to_end(&mut out_bytes).ok();
    let out = format!("{}.sealed.pdf", file.strip_suffix(".pdf").unwrap_or(file));
    std::fs::write(&out, out_bytes).unwrap_or_else(|_| die("cannot write sealed pdf"));
    println!("sealed   {out}");
    println!("  by     {cn}");
    println!("  sha256 {sha}");
}

fn sign_blob(file: &str) {
    let org = flag("org").unwrap_or_else(|| die("usage: sealbot sign-blob <file> --org <slug>"));
    let bytes = read(file);
    let digest = sha256_hex(&bytes);
    let r = post_json(&format!("{}/seal/blob", api()),
        serde_json::json!({ "sha256": digest, "org_slug": org }), true)
        .unwrap_or_else(|e| die(&format!("sign-blob failed: {e}")));
    let sig_b64 = s(&r, "sig_b64");
    let leaf = s(&r, "cert_pem");
    let chain = s(&r, "chain_pem");
    let cn = s(&r, "cert_cn");
    let identity = s(&r, "identity");
    if sig_b64.is_empty() || leaf.is_empty() { die("bad response from signing service"); }

    let sig_out = format!("{file}.sig");
    let pem_out = format!("{file}.pem");
    let chain_out = format!("{file}.chain.pem");
    std::fs::write(&sig_out, &sig_b64).unwrap_or_else(|_| die("cannot write .sig"));
    std::fs::write(&pem_out, &leaf).unwrap_or_else(|_| die("cannot write .pem"));
    std::fs::write(&chain_out, &chain).unwrap_or_else(|_| die("cannot write .chain.pem"));

    println!("signed   {file}  (cosign-compatible artifact seal)");
    println!("  by     {cn}   [{identity}]");
    println!("  sha256 {digest}  (file itself was NOT uploaded)");
    println!("  sig    {sig_out}");
    println!("  cert   {pem_out}  (+ {chain_out})");
    println!("  verify sealbot verify {file}   (or any cosign install:)");
    println!("         cosign verify-blob --certificate {pem_out} --certificate-chain {chain_out} \\");
    println!("           --signature {sig_out} --certificate-identity {identity} \\");
    println!("           --certificate-oidc-issuer-regexp '.*' {file}");
    show_sibling_anchor(file);
}

fn sign_image(image: &str) {
    let org = flag("org").unwrap_or_else(|| die("usage: sealbot sign-image <registry/repo:tag> --org <slug>"));
    let r = oci::ImageRef::parse(image).unwrap_or_else(|e| die(&e));
    let mut client = oci::Client::new();

    let img_digest = client
        .resolve_digest(&r)
        .unwrap_or_else(|e| die(&format!("could not resolve {image}: {e}")));

    let payload = oci::simple_signing_payload(&r.registry, &r.repo, &img_digest);
    let payload_sha = sha256_hex(&payload);
    let resp = post_json(
        &format!("{}/seal/blob", api()),
        serde_json::json!({ "sha256": payload_sha, "org_slug": org }),
        true,
    )
    .unwrap_or_else(|e| die(&format!("signing service error: {e}")));
    let sig_b64 = s(&resp, "sig_b64");
    let cert = s(&resp, "cert_pem");
    let chain = s(&resp, "chain_pem");
    let identity = s(&resp, "identity");
    let cn = s(&resp, "cert_cn");
    if sig_b64.is_empty() || cert.is_empty() {
        die("bad response from signing service");
    }

    let payload_d = client.push_blob(&r, &payload).unwrap_or_else(|e| die(&format!("push payload: {e}")));
    let config = b"{}";
    let config_d = client.push_blob(&r, config).unwrap_or_else(|e| die(&format!("push config: {e}")));
    let (manifest, tag) = oci::signature_manifest(
        &payload_d, payload.len(), &config_d, config.len(), &sig_b64, &cert, &chain, &img_digest,
    );
    client
        .push_manifest(&r, &tag, &manifest, oci::OCI_MANIFEST)
        .unwrap_or_else(|e| die(&format!("push signature manifest: {e}")));

    println!("signed   {}/{}", r.registry, r.repo);
    println!("  digest {img_digest}");
    println!("  by     {cn}   [{identity}]");
    println!("  sig    pushed as {}/{}:{tag}", r.registry, r.repo);
    println!("  verify cosign verify --certificate-identity {identity} \\");
    println!("           --certificate-oidc-issuer-regexp '.*' \\");
    println!("           {}/{}@{img_digest}", r.registry, r.repo);
    println!("         (or with our published key: cosign verify --key <letsseal.pub> <image>)");
}

fn attest_file(file: &str) {
    let org = flag("org").unwrap_or_else(|| die("usage: sealbot attest <file> --org <slug> --predicate <sbom.json> [--type spdxjson]"));
    let pred_path = flag("predicate").unwrap_or_else(|| die("--predicate <file> required (the SBOM / provenance JSON)"));
    let ptype = flag("type").unwrap_or_else(|| "custom".into());
    let bytes = read(file);
    let digest = sha256_hex(&bytes);
    let pred_raw = read(&pred_path);
    let predicate: serde_json::Value = serde_json::from_slice(&pred_raw)
        .unwrap_or_else(|_| die("--predicate must be a JSON file"));
    let r = post_json(&format!("{}/attest", api()),
        serde_json::json!({ "sha256": digest, "org_slug": org, "predicate": predicate,
                            "predicate_type": ptype, "subject_name": basename(file) }), true)
        .unwrap_or_else(|e| die(&format!("attest failed: {e}")));
    let bundle = r.get("bundle").cloned().unwrap_or(serde_json::Value::Null);
    let pubkey = s(&r, "pubkey_pem");
    let cn = s(&r, "cert_cn");
    let ptype_uri = s(&r, "predicate_type");
    if bundle.is_null() || pubkey.is_empty() { die("bad response from signing service"); }

    let bundle_out = format!("{file}.att.bundle");
    let pub_out = format!("{file}.pub");
    std::fs::write(&bundle_out, serde_json::to_string(&bundle).unwrap()).unwrap_or_else(|_| die("cannot write .att.bundle"));
    std::fs::write(&pub_out, &pubkey).unwrap_or_else(|_| die("cannot write .pub"));
    println!("attested {file}  ({ptype_uri})");
    println!("  by      {cn}");
    println!("  sha256  {digest}  (file itself was NOT uploaded)");
    println!("  bundle  {bundle_out}   key {pub_out}");
    println!("  verify  cosign verify-blob-attestation --bundle {bundle_out} --key {pub_out} \\");
    println!("            --type {ptype} --check-claims=true {file}");
}

fn attest_image(image: &str) {
    let org = flag("org").unwrap_or_else(|| die("usage: sealbot attest-image <registry/repo:tag> --org <slug> --predicate <sbom.json> [--type spdxjson]"));
    let pred_path = flag("predicate").unwrap_or_else(|| die("--predicate <file> required (the SBOM / provenance JSON)"));
    let ptype = flag("type").unwrap_or_else(|| "custom".into());
    let predicate: serde_json::Value = serde_json::from_slice(&read(&pred_path))
        .unwrap_or_else(|_| die("--predicate must be a JSON file"));

    let r = oci::ImageRef::parse(image).unwrap_or_else(|e| die(&e));
    let mut client = oci::Client::new();
    let img_digest = client.resolve_digest(&r).unwrap_or_else(|e| die(&format!("could not resolve {image}: {e}")));
    let img_hex = img_digest.trim_start_matches("sha256:");

    let resp = post_json(&format!("{}/attest", api()),
        serde_json::json!({ "sha256": img_hex, "org_slug": org, "predicate": predicate,
                            "predicate_type": ptype, "subject_name": format!("{}/{}", r.registry, r.repo) }), true)
        .unwrap_or_else(|e| die(&format!("signing service error: {e}")));
    let dsse = resp.get("dsse").cloned().unwrap_or(serde_json::Value::Null);
    let cert = s(&resp, "cert_pem");
    let chain = s(&resp, "chain_pem");
    let identity = s(&resp, "identity");
    let cn = s(&resp, "cert_cn");
    let ptype_uri = s(&resp, "predicate_type");
    let sig_b64 = dsse.pointer("/signatures/0/sig").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if dsse.is_null() || sig_b64.is_empty() || cert.is_empty() { die("bad response from signing service"); }

    let dsse_bytes = serde_json::to_vec(&dsse).unwrap();
    let dsse_d = client.push_blob(&r, &dsse_bytes).unwrap_or_else(|e| die(&format!("push dsse: {e}")));
    let config = b"{}";
    let config_d = client.push_blob(&r, config).unwrap_or_else(|e| die(&format!("push config: {e}")));
    let (manifest, tag) = oci::attestation_manifest(
        &dsse_d, dsse_bytes.len(), &config_d, config.len(), &sig_b64, &cert, &chain, &ptype_uri, &img_digest);
    client.push_manifest(&r, &tag, &manifest, oci::OCI_MANIFEST)
        .unwrap_or_else(|e| die(&format!("push attestation manifest: {e}")));

    println!("attested {}/{}  ({ptype_uri})", r.registry, r.repo);
    println!("  digest {img_digest}");
    println!("  by     {cn}   [{identity}]");
    println!("  att    pushed as {}/{}:{tag}", r.registry, r.repo);
    println!("  verify cosign verify-attestation --type {ptype} \\");
    println!("           --certificate-identity {identity} --certificate-oidc-issuer-regexp '.*' \\");
    println!("           {}/{}@{img_digest}", r.registry, r.repo);
    println!("         (or with our published key: cosign verify-attestation --key <letsseal.pub> --type {ptype} <image>)");
}

fn issue() {
    let usage = "usage: sealbot issue --id <id> --cn \"<subject>\" [--profile document|code|data]";
    let id = flag("id").unwrap_or_else(|| die(usage));
    let cn = flag("cn").unwrap_or_else(|| die(usage));
    let profile = flag("profile").unwrap_or_else(|| "document".into());
    let key_path = format!("{id}.key");
    if !Command::new("openssl").args(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", &key_path])
        .status().map(|s| s.success()).unwrap_or(false) {
        die("openssl not found (needed to generate the key locally)");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o600));
    }
    let csr = Command::new("openssl").args(["req", "-new", "-key", &key_path, "-subj", &format!("/CN={cn}/O={cn}/C=GB")])
        .output().unwrap_or_else(|_| die("openssl req failed"));
    let csr_pem = String::from_utf8_lossy(&csr.stdout).to_string();
    let r = post_json(&format!("{}/cert/sign", api()), serde_json::json!({ "id": id, "csr": csr_pem, "profile": profile }), true)
        .unwrap_or_else(|e| die(&format!("issue failed: {e}")));
    std::fs::write(format!("{id}.crt"), s(&r, "certificate")).ok();
    std::fs::write(format!("{id}.chain.pem"), s(&r, "chain")).ok();
    println!("issued   {id}  (profile: {})", s(&r, "profile"));
    println!("  key    {key_path}   (kept locally — the CA never saw it)");
    println!("  cert   {id}.crt");
    println!("  chain  {id}.chain.pem");
}

const HELP: &str = "\
sealbot — timestamp any file on Bitcoin and prove it existed, unaltered.

  sealbot anchor <file> [--publish]      hash locally -> writes <file>.ots
                                          (--publish also registers a public proof page)
  sealbot verify <file>                  check a sealed file (PDF, C2PA media, XML, S/MIME .eml, <file>+.sig, or <file>+.sig+.pem), or an .ots
  sealbot watch  <dir> [--mode anchor|publish|seal] [--interval <sec>] [--once]
                                          notarise a folder continuously, idempotently

Advanced — keyed signing (needs the signing service + a bearer token):
  sealbot seal   <file> --org <slug>         seal any file with your CA
                                             (PDF->PAdES; media->C2PA; XML->XML-DSig; .eml->S/MIME; else->.sig)
  sealbot sign-blob <file> --org <slug>      cosign-compatible artifact seal -> <file>.sig + <file>.pem
                                             (for build artifacts, SBOMs; needs a code cert)
  sealbot sign-image <registry/repo:tag> --org <slug>
                                             sign an OCI image in its registry so `cosign verify <image>` works
                                             (pushes a .sig next to the image; SEALBOT_REGISTRY_USER/_PASS for private registries)
  sealbot attest <file> --org <slug> --predicate <sbom.json> [--type spdxjson]
                                             sign an SBOM / provenance attestation -> <file>.att.bundle
                                             (verifies with cosign verify-blob-attestation)
  sealbot attest-image <registry/repo:tag> --org <slug> --predicate <sbom.json> [--type spdxjson]
                                             attach an attestation to an image so `cosign verify-attestation <image>` works
  sealbot issue  --id <id> --cn \"<subject>\" [--profile document|code|data]

  --api <url>   | SEALBOT_API    signing service (default http://127.0.0.1:8081)
  --app <url>   | SEALBOT_APP    hosted app      (default http://localhost:3000)
  --token <tok> | SEALBOT_TOKEN  bearer for the keyed service

Hash-only by default: the file never leaves your machine, only its 32-byte digest.
Every .ots verifies against Bitcoin with stock `ots verify <file>`. Let's Seal is
the open standard for sealing anything — every seal chains to a published root, and
trust is self-anchored: the proof carries everything a verifier needs.";

fn main() {
    let value_flags = ["--api", "--app", "--token", "--org", "--reason", "--id", "--cn", "--profile", "--mode", "--interval", "--state", "--manifest", "--predicate", "--type"];
    let raw: Vec<String> = std::env::args().skip(1).collect();
    let mut positionals: Vec<String> = Vec::new();
    let mut i = 0;
    while i < raw.len() {
        let a = &raw[i];
        if a.starts_with("--") {
            if value_flags.contains(&a.as_str()) { i += 1; }
        } else {
            positionals.push(a.clone());
        }
        i += 1;
    }
    let cmd = positionals.first().map(|s| s.as_str()).unwrap_or("");
    let arg = positionals.get(1).map(|s| s.as_str()).unwrap_or("");
    match cmd {
        "" | "help" | "--help" => println!("{HELP}"),
        "anchor" => { if arg.is_empty() { die("usage: sealbot anchor <file> [--publish]"); } anchor(arg, false); }
        "verify" => { if arg.is_empty() { die("usage: sealbot verify <file>   (a sealed PDF, or an .ots proof)"); } verify(arg); }
        "watch" => { if arg.is_empty() { die("usage: sealbot watch <dir> [--mode anchor|publish|seal] [--once]"); } watch(arg); }
        "seal" => { if arg.is_empty() { die("usage: sealbot seal <file> --org <slug>"); } seal(arg); }
        "sign-blob" => { if arg.is_empty() { die("usage: sealbot sign-blob <file> --org <slug>"); } sign_blob(arg); }
        "sign-image" => { if arg.is_empty() { die("usage: sealbot sign-image <registry/repo:tag> --org <slug>"); } sign_image(arg); }
        "attest" => { if arg.is_empty() { die("usage: sealbot attest <file> --org <slug> --predicate <sbom.json> [--type spdxjson]"); } attest_file(arg); }
        "attest-image" => { if arg.is_empty() { die("usage: sealbot attest-image <registry/repo:tag> --org <slug> --predicate <sbom.json> [--type spdxjson]"); } attest_image(arg); }
        "issue" => issue(),
        "notarize" => { if arg.is_empty() { die("usage: sealbot anchor <file> --publish"); } notarize(arg); }
        "upgrade" => { if arg.is_empty() { die("usage: sealbot verify <file>.ots"); } upgrade(arg); }
        other => die(&format!("unknown command '{other}'. Run 'sealbot help'.")),
    }
}
