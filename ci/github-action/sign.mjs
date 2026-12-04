export async function post(app, token, endpoint, anchor, payload) {
  const res = await fetch(`${app}/api/v1/${endpoint}?anchor=${anchor ? 1 : 0}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(120_000),
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`${endpoint} returned HTTP ${res.status}`);
  try {
    return await res.json();
  } catch {
    throw new Error(`${endpoint} returned invalid JSON`);
  }
}

export function signBlob({ app, token, anchor, digest, name }) {
  return post(app, token, "seal/blob", anchor, { sha256: digest, title: name });
}

export function attestProvenance({ app, token, anchor, digest, name, predicate }) {
  return post(app, token, "attest", anchor, {
    sha256: digest,
    predicate,
    predicateType: "slsaprovenance",
    subjectName: name,
    title: `${name} (SLSA provenance)`,
  });
}
