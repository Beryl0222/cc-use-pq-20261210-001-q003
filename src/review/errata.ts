import { compare, key } from "../corpus/fields.js";
import type { ErrataRecord } from "../corpus/replay.js";
import type { Inspection } from "./report.js";

export interface ErrataRegister {
  cutoff: number;
  applied: ErrataRecord[];
  scheduled: ErrataRecord[];
  pending: ErrataRecord[];
}

export function errataRegister(data: Inspection, issuer: unknown = null): ErrataRegister {
  const name = issuer===null ? null : key(issuer,"issuer");
  if (name && !data.settings.institutions.some(item=>item.id===name)) {
    throw new Error("unknown issuer "+name);
  }
  const visible = data.corpus.errata
    .filter(row=>name===null || row.location.issuer===name)
    .sort((a,b)=>compare(a.id,b.id)||a.version-b.version);
  return {
    cutoff:data.requested.cutoff,
    applied:visible.filter(row=>row.state==="applied"),
    scheduled:visible.filter(row=>row.state==="scheduled"),
    pending:visible.filter(row=>row.state==="pending"),
  };
}
