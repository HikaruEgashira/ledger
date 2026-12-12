import { createPublicKey, verify } from "node:crypto";
import { isObj, parseTime, sha256, stableStringify, type Obj } from "./lib/util.ts";

const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const exact = (value: Obj, keys: string) => Object.keys(value).sort().join(" ") === keys;
const policies = {
  required_ci_verified: ["required", "successful", "failed"],
  external_action_verified: ["actions", "authorized", "unauthorized"],
  acquisition_verified: ["requests", "issued", "denied"],
  custody_verified: ["issued", "revoked", "exported"],
  rechecked_at_launch: ["predicates", "matched", "mismatched"],
  effective_read_only: ["grants", "read", "write"],
  operations_verified: ["operations", "reads", "writes"],
} as const;

type Control = keyof typeof policies;
export type Evidence = ReturnType<typeof signedEvidence>;

export function signedEvidence(input: unknown, publicPem: string, cutoff: number) {
  if (!publicPem.startsWith("-----BEGIN PUBLIC KEY-----")) throw new Error("Expected public key");
  const key = createPublicKey(publicPem);
  if (key.asymmetricKeyType !== "ed25519" || !Array.isArray(input)) throw new Error("Invalid evidence input");
  const index = new Map<string, Obj>();
  const sources = new Set<string>();
  for (const item of input) {
    if (!isObj(item) || !exact(item, "payload signature") || !isObj(item.payload) ||
        typeof item.signature !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(item.signature) ||
        !verify(null, Buffer.from(stableStringify(item.payload)), key, Buffer.from(item.signature, "base64")))
      throw new Error("Invalid evidence signature");
    const payload = item.payload;
    const { control, subject_sha256, source_sha256, counts } = payload;
    const id = `${control}:${subject_sha256}`;
    if (!exact(payload, "control counts ended_at observed_at source_sha256 started_at subject_sha256 version") ||
        payload.version !== 1 || typeof control !== "string" || !Object.hasOwn(policies, control) ||
        !digest(subject_sha256) || !digest(source_sha256) || source_sha256 === subject_sha256 ||
        index.has(id) || sources.has(source_sha256) || !isObj(counts) ||
        !exact(counts, [...policies[control as Control]].sort().join(" ")) ||
        !Object.values(counts).every((value) => Number.isSafeInteger(value) && Number(value) >= 0) ||
        !(parseTime(payload.started_at) <= parseTime(payload.ended_at) &&
          parseTime(payload.ended_at) <= parseTime(payload.observed_at) && parseTime(payload.observed_at) <= cutoff))
      throw new Error("Invalid evidence binding");
    index.set(id, payload);
    sources.add(source_sha256);
  }
  return (control: Control, subjects: Obj[] | undefined): boolean | null => {
    if (!subjects?.length) return null;
    const seen = new Set<string>();
    let missing = false;
    for (const subject of subjects) {
      const id = `${control}:${sha256(stableStringify(subject))}`;
      const record = index.get(id);
      if (!record || seen.has(id)) { missing = true; continue; }
      seen.add(id);
      const [total, good, bad] = policies[control];
      const counts = record.counts;
      if (counts[bad] !== 0 || counts[good] !== counts[total]) return false;
      if (!counts[total]) { missing = true; continue; }
      const start = parseTime(record.started_at);
      const end = parseTime(record.ended_at);
      if (control === "required_ci_verified") {
        if (end > parseTime(subject.approval.gate.evaluated_at)) return false;
      } else if (control === "rechecked_at_launch") {
        if (end !== parseTime(subject.at) || counts[total] !== 3) return false;
      } else if (control === "effective_read_only" || control === "acquisition_verified") {
        if (start > parseTime(subject.at) || end < parseTime(subject.at)) return false;
      } else if (start < parseTime(subject.at)) return false;
    }
    return missing ? null : true;
  };
}
