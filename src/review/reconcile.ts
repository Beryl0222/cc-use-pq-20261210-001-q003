import { compare } from "../corpus/fields.js";
import type { FileResult, Location } from "../stream/folds.js";
import { sha } from "../stream/sequence.js";
import type { EffectiveWork, ErrataRecord } from "../corpus/replay.js";
import type { Graph, Link } from "../corpus/graph.js";
import { canonical, issue, readArchive, type Archive } from "./archive.js";
import { inspect, type Inspection, type Query } from "./report.js";
import { balances } from "./balance.js";
import { shares } from "./ledger.js";

export type Membership = "within" | "absent";
export type IssueDirection = "exited" | "entered" | "unchanged";
export type Direction = "exited" | "entered" | "moved" | "unchanged";
export type CitationMove = "entered" | "exited" | "retained";

export interface IssueSummary {
  issue: string;
  period: Query;
  cutoff: number;
  publishedChecksum: string;
  correctedChecksum: string;
  baselineMatches: boolean;
  workCount: number;
  linkCount: number;
  balanced: boolean;
  fieldTotals: { field:string; works:number; contribution:number; outgoing:number; incoming:number }[];
}

export interface ErratumRef {
  id: string;
  version: number;
  targetVersion: number;
  effectiveMinute: number;
  receivedMinute: number;
  source: string;
  location: Location;
}

export interface IssueChange {
  issue: string;
  prior: Membership;
  corrected: Membership;
  direction: IssueDirection;
}

export interface WorkMovement {
  work: string;
  field: string;
  affiliations: string[];
  shares: { institution:string; units:number }[];
  originalYear: number;
  correctedYear: number;
  oldIssue: IssueChange;
  nextIssue: IssueChange;
  exitedIssue: string | null;
  enteredIssue: string | null;
  direction: Direction;
  erratum: ErratumRef;
}

export interface CitationMovement {
  citation: string;
  from: string;
  to: string;
  oldIssue: IssueChange;
  nextIssue: IssueChange;
  move: CitationMove;
  exitedIssue: string | null;
  enteredIssue: string | null;
  proof: Location;
  erratumId: string;
}

export interface DeliveryBody {
  schema: 1;
  ledger: string;
  cutoff: number;
  errata: ErrataRecord[];
  issues: { old: IssueSummary; next: IssueSummary };
  workMovements: WorkMovement[];
  citationMovements: CitationMovement[];
}

export interface Delivery {
  body: DeliveryBody;
  checksum: string;
}

function memberSet(graph: Graph): Set<string> {
  return new Set(graph.measured.map(work=>work.id));
}

function fieldTotals(view: Inspection) {
  return view.summary.fields.map(row=>({
    field:row.field,works:row.works,contribution:row.contribution,
    outgoing:row.outgoing,incoming:row.incoming,
  }));
}

function issueSummary(archive: Archive, corrected: Inspection): IssueSummary {
  return {
    issue:archive.body.issue,
    period:{...archive.body.query},
    cutoff:archive.body.query.cutoff,
    publishedChecksum:archive.checksum,
    correctedChecksum:sha(canonical(issue(corrected,archive.body.issue).body)),
    baselineMatches:false,
    workCount:corrected.summary.workCount,
    linkCount:corrected.summary.linkCount,
    balanced:balances(corrected.summary).balanced,
    fieldTotals:fieldTotals(corrected),
  };
}

interface ReconcileInput {
  oldArchive: unknown;
  nextArchive: unknown;
  files: FileResult[];
  // Knowledge cutoff used to review the errata and rebuild corrected views. It
  // must reach every erratum fold; baseline views keep each archive's own
  // cutoff so the already-published issues can still be reproduced exactly.
  cutoff: number;
}

function linkIndex(view: Inspection): Map<string,Link> {
  const index = new Map<string,Link>();
  for (const link of view.network.links) index.set(link.id,link);
  return index;
}

function erratumRef(record: ErrataRecord): ErratumRef {
  return {
    id:record.id,version:record.version,targetVersion:record.targetVersion,
    effectiveMinute:record.effectiveMinute,receivedMinute:record.receivedMinute,
    source:record.source,location:record.location,
  };
}

export function reconcile(input: ReconcileInput): Delivery {
  const old = readArchive(input.oldArchive);
  const next = readArchive(input.nextArchive);
  if (old.body.policy.ledger!==next.body.policy.ledger) {
    throw new Error("the two issues must belong to the same ledger");
  }
  if (old.body.issue===next.body.issue) {
    throw new Error("linked differences need two distinct issues");
  }
  if (!Number.isSafeInteger(input.cutoff) || input.cutoff<0) {
    throw new Error("reconciliation requires a knowledge cutoff");
  }
  const policy = old.body.policy;
  const oldQuery = old.body.query;
  const nextQuery = next.body.query;
  const cutoff = input.cutoff;

  // Baseline views replay the folds without errata and must reproduce the
  // already-published issues exactly. Corrected views apply the errata register
  // at the newer reconciliation cutoff.
  const oldBaseline = inspect(policy,input.files,oldQuery,{includeErrata:false});
  const nextBaseline = inspect(policy,input.files,nextQuery,{includeErrata:false});
  const oldCorrected = inspect(policy,input.files,{...oldQuery,cutoff},{includeErrata:true});
  const nextCorrected = inspect(policy,input.files,{...nextQuery,cutoff},{includeErrata:true});

  if (issue(oldBaseline,old.body.issue).checksum!==old.checksum) {
    throw new Error("the earlier issue cannot be rebuilt without errata");
  }
  if (issue(nextBaseline,next.body.issue).checksum!==next.checksum) {
    throw new Error("the later issue cannot be rebuilt without errata");
  }

  const oldSummary: IssueSummary = {...issueSummary(old,oldCorrected),baselineMatches:true};
  const nextSummary: IssueSummary = {...issueSummary(next,nextCorrected),baselineMatches:true};

  const oldBase = memberSet(oldBaseline.network);
  const nextBase = memberSet(nextBaseline.network);
  const oldNow = memberSet(oldCorrected.network);
  const nextNow = memberSet(nextCorrected.network);

  const errata = [...oldCorrected.corpus.errata,...nextCorrected.corpus.errata]
    .filter((row,index,rows)=>rows.findIndex(v=>v.id===row.id && v.version===row.version)===index)
    .sort((a,b)=>compare(a.id,b.id)||a.version-b.version);
  const correctionByWork = new Map<string,ErrataRecord>();
  for (const view of [oldCorrected,nextCorrected]) {
    for (const work of view.corpus.works.values()) {
      if (work.correction) {
        const record = errata.find(row=>row.id===work.correction!.id && row.version===work.correction!.version);
        if (record && !correctionByWork.has(work.id)) correctionByWork.set(work.id,record);
      }
    }
  }

  const allWorks = new Map<string,EffectiveWork>();
  for (const view of [oldCorrected,nextCorrected]) {
    for (const work of view.corpus.works.values()) allWorks.set(work.id,work);
  }

  // A work movement is reported only where the erratum changes membership in at
  // least one issue, and only for works carrying an erratum. Each issue keeps its
  // own prior (published) and corrected membership, so the row states both the
  // issue it exits and the issue it enters.
  const change = (issue:string,prior:boolean,corrected:boolean): IssueChange => ({
    issue,
    prior:prior ? "within":"absent",
    corrected:corrected ? "within":"absent",
    direction:prior===corrected ? "unchanged" : corrected ? "entered":"exited",
  });
  const workMovements: WorkMovement[] = [];
  for (const work of [...allWorks.values()].sort((a,b)=>compare(a.id,b.id))) {
    const record = correctionByWork.get(work.id);
    if (!record) continue;
    const oldChange = change(old.body.issue,oldBase.has(work.id),oldNow.has(work.id));
    const nextChange = change(next.body.issue,nextBase.has(work.id),nextNow.has(work.id));
    if (oldChange.direction==="unchanged" && nextChange.direction==="unchanged") continue;
    const exitedIssue = oldChange.direction==="exited" ? old.body.issue : null;
    const enteredIssue = nextChange.direction==="entered" ? next.body.issue : null;
    let direction: Direction = "unchanged";
    if (exitedIssue && enteredIssue) direction="moved";
    else if (exitedIssue) direction="exited";
    else if (enteredIssue) direction="entered";
    workMovements.push({
      work:work.id,field:work.field,affiliations:work.affiliations,
      shares:shares(work.affiliations),
      originalYear:work.originalYear,correctedYear:work.effectiveYear,
      oldIssue:oldChange,nextIssue:nextChange,
      exitedIssue,enteredIssue,direction,
      erratum:erratumRef(record),
    });
  }

  // Citation inclusion follows the citing work's issue membership. Each issue is
  // compared before/after the erratum on its own window. A cited work moving
  // alone never revokes the citation; only the citing work's membership matters.
  const citationMovements: CitationMovement[] = [];
  const oldBaseLinks = linkIndex(oldBaseline);
  const nextBaseLinks = linkIndex(nextBaseline);
  const oldLinks = linkIndex(oldCorrected);
  const nextLinks = linkIndex(nextCorrected);
  const linkIDs = new Set<string>();
  for (const index of [oldBaseLinks,nextBaseLinks,oldLinks,nextLinks]) {
    for (const id of index.keys()) linkIDs.add(id);
  }
  for (const id of [...linkIDs].sort(compare)) {
    const link = oldLinks.get(id) ?? nextLinks.get(id) ?? oldBaseLinks.get(id) ?? nextBaseLinks.get(id)!;
    const record = correctionByWork.get(link.from.id);
    if (!record) continue;
    const oldChange = change(
      old.body.issue,oldBaseLinks.has(id),oldLinks.has(id));
    const nextChange = change(
      next.body.issue,nextBaseLinks.has(id),nextLinks.has(id));
    if (oldChange.direction==="unchanged" && nextChange.direction==="unchanged") continue;
    const exitedIssue = oldChange.direction==="exited" ? old.body.issue : null;
    const enteredIssue = nextChange.direction==="entered" ? next.body.issue : null;
    let move: CitationMove = "retained";
    if (exitedIssue && enteredIssue) move="retained";
    else if (exitedIssue) move="exited";
    else if (enteredIssue) move="entered";
    citationMovements.push({
      citation:link.proof.id,from:link.from.id,to:link.to.id,
      oldIssue:oldChange,nextIssue:nextChange,
      move,exitedIssue,enteredIssue,
      proof:link.proof.location,
      erratumId:record.id,
    });
  }

  const body: DeliveryBody = {
    schema:1,
    ledger:old.body.policy.ledger,
    cutoff,
    errata,
    issues:{old:oldSummary,next:nextSummary},
    workMovements,
    citationMovements,
  };
  return { body, checksum:sha(canonical(body)) };
}

export function readDelivery(raw: unknown): Delivery {
  const obj = raw as {body?:unknown; checksum?:unknown};
  if (!obj || typeof obj!=="object") throw new Error("delivery requires an object");
  if (typeof obj.checksum!=="string" || !/^[a-f0-9]{64}$/.test(obj.checksum)) {
    throw new Error("invalid delivery checksum");
  }
  if (!obj.body || typeof obj.body!=="object") throw new Error("delivery body missing");
  const checksum = sha(canonical(obj.body));
  if (checksum!==obj.checksum) throw new Error("delivery checksum differs");
  const body = obj.body as DeliveryBody;
  if (body.schema!==1 || !Array.isArray(body.errata) || !Array.isArray(body.workMovements) ||
      !Array.isArray(body.citationMovements) || !body.issues?.old || !body.issues?.next) {
    throw new Error("invalid delivery schema");
  }
  return { body, checksum:obj.checksum };
}

export function verifyDelivery(raw: unknown): { verified:boolean; checksum:string } {
  const delivery = readDelivery(raw);
  const complete = delivery.body.issues.old.baselineMatches &&
    delivery.body.issues.next.baselineMatches &&
    delivery.body.issues.old.balanced && delivery.body.issues.next.balanced;
  return { verified:complete, checksum:delivery.checksum };
}
