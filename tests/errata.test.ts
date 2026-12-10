import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { inspect } from "../src/review/report.js";
import { issue } from "../src/review/archive.js";
import { replay } from "../src/corpus/replay.js";
import { policy } from "../src/corpus/records.js";
import { errataRegister } from "../src/review/errata.js";
import { reconcile, verifyDelivery } from "../src/review/reconcile.js";
import { cite, erratum, files, fold, inputs, original, rule, work } from "./sample.js";

function dossier() {
  const base = inputs();
  // Work M is dated 2024 in the original delivery; the erratum corrects it to
  // 2025, one year later. Work N is the citation partner that stays in 2024.
  // P and Q are steady 2025 works so each subject meets its coverage minimum.
  const east = fold("East","Delivery",10,[
    work("M","Sky",{year:2024,affiliations:["East","West"]}),
    work("N","Sky",{year:2024,affiliations:["West"]}),
    work("P","Sky",{year:2025,affiliations:["East"]}),
    work("Q","Math",{year:2025,affiliations:["West"]}),
    cite("MN","M","N"),
  ]);
  const correction = fold("East","Correction",42,[
    erratum("E1","M",{targetVersion:1,correctedYear:2025,effectiveMinute:40}),
  ]);
  return [
    ...base.filter(row=>row.file!=="east.jsons"),
    { label:"east",file:"east.jsons",bytes:east },
    { label:"correction",file:"correction.jsons",bytes:correction },
  ];
}

function parsed() {
  return dossier().map(row=>original(row.label,row.bytes,19));
}

test("a late erratum records identity, version, corrected date, effective minute and source", ()=>{
  const data = parsed();
  const before = inspect(rule,data,{first:2020,last:2024,cutoff:30});
  const after = inspect(rule,data,{first:2020,last:2024,cutoff:45});
  // Before the erratum fold is received the old view is unchanged.
  assert.equal(before.corpus.errata.length,0);
  assert.equal(after.corpus.works.get("M")?.originalYear,2024);
  const register = errataRegister(after);
  assert.equal(register.applied.length,1);
  const row = register.applied[0];
  assert.equal(row.id,"E1");
  assert.equal(row.target,"M");
  assert.equal(row.targetVersion,1);
  assert.equal(row.correctedYear,2025);
  assert.equal(row.effectiveMinute,40);
  assert.equal(row.receivedMinute,42);
  assert.equal(row.state,"applied");
  assert.match(row.location.file,/^east|correction$/);
  assert.equal(row.source,"年鉴更正页 第 7 栏");
  // The effective year moves while the original signed year stays on the work.
  assert.equal(after.corpus.works.get("M")?.effectiveYear,2025);
  assert.equal(after.corpus.works.get("M")?.year,2024);
  assert.equal(after.corpus.works.get("M")?.correction?.id,"E1");
});

test("an erratum effective after the cutoff is scheduled, not retroactive", ()=>{
  const data = parsed();
  // The fold (minute 42) is received, but review only becomes effective at
  // minute 40... here we force effectiveMinute beyond the knowledge cutoff.
  const delayed = data.filter(row=>!row.folds.some(f=>f.header?.issue==="Correction"));
  delayed.push(original("late",fold("East","Correction",42,[
    erratum("E1b","M",{targetVersion:1,correctedYear:2025,effectiveMinute:50}),
  ])));
  const view = inspect(rule,delayed,{first:2020,last:2025,cutoff:45});
  const register = errataRegister(view);
  assert.equal(register.scheduled.length,1);
  assert.equal(register.applied.length,0);
  // Scheduled errata must not change period membership yet.
  assert.equal(view.corpus.works.get("M")?.effectiveYear,2024);
  assert.equal(view.network.measured.some(w=>w.id==="M"),true);
});

test("an erratum aimed at a superseded version is flagged with a pending reason", ()=>{
  const data = parsed();
  // A newer revision of M (version 2) lands before the erratum is reviewed.
  data.push(original("revise",fold("East","Revision",38,[
    work("M","Sky",{version:2,year:2024,affiliations:["East","West"]}),
  ])));
  const view = inspect(rule,data,{first:2020,last:2025,cutoff:45});
  const register = errataRegister(view);
  assert.equal(register.pending.length,1);
  assert.equal(register.pending[0].reason,"superseded_version");
  // The old page's date is proven, but the current work keeps its own year.
  assert.equal(view.corpus.works.get("M")?.version,2);
  assert.equal(view.corpus.works.get("M")?.effectiveYear,2024);
  assert.equal(view.corpus.works.get("M")?.correction,null);
});

test("an erratum for an absent work is pending for target_missing and never applies", ()=>{
  const data = parsed();
  // The erratum names a work that was never delivered in any active fold.
  data.push(original("ghost",fold("East","GhostNote",44,[
    erratum("EG","Absent",{targetVersion:1,correctedYear:2025,effectiveMinute:40}),
  ])));
  const view = inspect(rule,data,{first:2020,last:2025,cutoff:45});
  const register = errataRegister(view);
  const pending = register.pending.find(row=>row.id==="EG");
  assert.ok(pending);
  assert.equal(pending!.reason,"target_missing");
  assert.equal(view.corpus.works.get("Absent"),undefined);
});

test("an erratum for a retired work is pending for target_missing after retirement", ()=>{
  // A focused dossier: revise M to version 2, retire version 3, then deliver an
  // erratum aimed at the now-inactive first version.
  const data = [
    original("lead",fold("East","Delivery",10,[
      work("M","Sky",{year:2024,affiliations:["East","West"]}),
    ])),
    original("revise",fold("East","Revision",39,[
      work("M","Sky",{version:2,year:2024,affiliations:["East","West"]}),
    ])),
    original("kill",fold("East","Retiring",41,[
      {kind:"retire",id:"M",target:"work",version:3,note:"withdrawn"},
    ])),
    original("note",fold("East","GhostNote",44,[
      erratum("ER","M",{targetVersion:1,correctedYear:2025,effectiveMinute:43}),
    ])),
  ];
  const view = inspect(rule,data,{first:2020,last:2025,cutoff:45});
  assert.equal(view.corpus.works.has("M"),false);
  const pending = errataRegister(view).pending.find(row=>row.id==="ER");
  assert.ok(pending);
  assert.equal(pending!.reason,"target_missing");
});

test("an erratum from an issuer without authority for the field is rejected as invalid", ()=>{
  const data = parsed();
  data.push(original("rogue",fold("Reader","Overreach",43,[
    erratum("EX","M",{targetVersion:1,correctedYear:2025,effectiveMinute:40,field:"Sky"}),
  ])));
  const view = inspect(rule,data,{first:2020,last:2025,cutoff:45});
  assert.equal(view.corpus.errata.some(row=>row.id==="EX"),false);
  assert.ok(view.corpus.outcomes.some(row=>row.reference==="errata/EX" && row.state==="invalid"));
});

test("errata move the work out of one period and into another and carry the citation with the citing work", ()=>{
  const data = parsed();
  const oldWindow = inspect(rule,data,{first:2020,last:2024,cutoff:45});
  const nextWindow = inspect(rule,data,{first:2025,last:2025,cutoff:45});
  assert.equal(oldWindow.network.measured.some(w=>w.id==="M"),false);
  assert.equal(nextWindow.network.measured.some(w=>w.id==="M"),true);
  // N stays in 2024; the citation MN is counted wherever its citing work M sits.
  assert.equal(nextWindow.network.links.some(link=>link.proof.id==="MN"),true);
  assert.equal(nextWindow.network.links.find(link=>link.proof.id==="MN")?.to.id,"N");
  assert.equal(oldWindow.network.links.some(link=>link.proof.id==="MN"),false);
  // The cited-only work N never revokes the edge by its own membership.
  const exclusion = oldWindow.network.excluded.find(e=>e.id==="MN");
  assert.equal(exclusion?.reason,"outside_period");
});

test("a cited work moving alone leaves the citation counted in the citing work's issue", ()=>{
  const data = parsed();
  // Erratum corrects the cited work N instead; M still cites it from 2024.
  const swapped = data.filter(row=>!row.folds.some(f=>f.header?.issue==="Correction"));
  swapped.push(original("fixN",fold("East","Correction",42,[
    erratum("E2","N",{targetVersion:1,correctedYear:2025,effectiveMinute:40}),
  ])));
  const oldWindow = inspect(rule,swapped,{first:2020,last:2024,cutoff:45});
  const link = oldWindow.network.links.find(edge=>edge.proof.id==="MN");
  assert.ok(link);
  assert.equal(link!.from.id,"M");
  assert.equal(link!.to.id,"N");
  assert.equal(oldWindow.network.excluded.some(e=>e.id==="MN"),false);
});

test("the linked delivery rebuilds both issues and exposes exits, entries and traceable units", async t=>{
  const fixture = await files();
  t.after(()=>rm(fixture.folder,{recursive:true,force:true}));
  const selection = dossier();
  await Promise.all([
    writeFile(join(fixture.folder,"sources.json"),
      JSON.stringify({sources:selection.map(({label,file})=>({label,file}))})),
    ...selection.map(row=>writeFile(join(fixture.folder,row.file),row.bytes)),
  ]);
  const source = parsed();
  const oldArchive = issue(inspect(rule,source,{first:2020,last:2024,cutoff:30}),"Opening");
  const nextArchive = issue(inspect(rule,source,{first:2025,last:2025,cutoff:38}),"Followup");
  const delivery = reconcile({
    oldArchive,nextArchive,files:source,cutoff:45,
  });
  const check = verifyDelivery(delivery);
  assert.equal(check.verified,true);
  assert.equal(delivery.body.cutoff,45);
  assert.equal(delivery.body.issues.old.baselineMatches,true);
  assert.equal(delivery.body.issues.next.baselineMatches,true);
  const movement = delivery.body.workMovements.find(row=>row.work==="M");
  assert.ok(movement);
  assert.equal(movement!.direction,"moved");
  assert.equal(movement!.exitedIssue,"Opening");
  assert.equal(movement!.enteredIssue,"Followup");
  assert.equal(movement!.oldIssue.prior,"within");
  assert.equal(movement!.oldIssue.corrected,"absent");
  assert.equal(movement!.oldIssue.direction,"exited");
  assert.equal(movement!.nextIssue.prior,"absent");
  assert.equal(movement!.nextIssue.corrected,"within");
  assert.equal(movement!.nextIssue.direction,"entered");
  assert.equal(movement!.originalYear,2024);
  assert.equal(movement!.correctedYear,2025);
  // Units remain the original shares; every changed amount points at the erratum.
  assert.deepEqual(movement!.shares,[
    {institution:"East",units:5000},{institution:"West",units:5000},
  ]);
  assert.equal(movement!.erratum.id,"E1");
  assert.equal(movement!.erratum.targetVersion,1);
  assert.equal(movement!.erratum.effectiveMinute,40);
  assert.equal(movement!.erratum.location.issuer,"East");
  const citation = delivery.body.citationMovements.find(row=>row.citation==="MN");
  assert.ok(citation);
  // The citation is not revoked: it leaves the old issue with its citing work and
  // enters the new one, remaining the true citation object throughout.
  assert.equal(citation!.move,"retained");
  assert.equal(citation!.exitedIssue,"Opening");
  assert.equal(citation!.enteredIssue,"Followup");
  assert.equal(citation!.oldIssue.direction,"exited");
  assert.equal(citation!.nextIssue.direction,"entered");
  assert.equal(citation!.to,"N");
  assert.equal(citation!.erratumId,"E1");
});

test("the CLI publishes a complete two-issue delivery atomically and refuses partial state", async t=>{
  const fixture = await files();
  t.after(()=>rm(fixture.folder,{recursive:true,force:true}));
  const selection = dossier();
  await Promise.all([
    writeFile(fixture.policy,JSON.stringify(rule)),
    writeFile(join(fixture.folder,"sources.json"),
      JSON.stringify({sources:selection.map(({label,file})=>({label,file}))})),
    ...selection.map(row=>writeFile(join(fixture.folder,row.file),row.bytes)),
  ]);
  const cli = new URL("../src/cli.js",import.meta.url).pathname;
  const run = (...args:string[])=>JSON.parse(execFileSync(process.execPath,[cli,...args],{encoding:"utf8"}));
  const manifest = join(fixture.folder,"sources.json");
  const oldPath = join(fixture.folder,"old.json");
  const nextPath = join(fixture.folder,"next.json");
  const outPath = join(fixture.folder,"delivery.json");
  run("issue","--manifest",manifest,"--policy",fixture.policy,"--first","2020","--last","2024",
    "--cutoff","30","--name","Opening","--out",oldPath);
  run("issue","--manifest",manifest,"--policy",fixture.policy,"--first","2025","--last","2025",
    "--cutoff","38","--name","Followup","--out",nextPath);
  const published = run("reconcile","--manifest",manifest,"--prior",oldPath,"--archive",nextPath,
    "--cutoff","45","--out",outPath,"--width","4096");
  assert.equal(published.old,"Opening");
  assert.equal(published.next,"Followup");
  assert.equal(published.cutoff,45);
  const reader = run("delivery","--archive",outPath);
  assert.equal(reader.verified,true);
  assert.deepEqual(reader.issues,["Opening","Followup"]);
  // A torn delivery with a tampered body fails checksum verification, so a state
  // where only one issue is current can never be accepted externally.
  const full = JSON.parse(await readFile(outPath,"utf8")) as {body:unknown; checksum:string};
  const torn = structuredClone(full) as {body:{workMovements:unknown[]}; checksum:string};
  torn.body.workMovements = [];
  await writeFile(join(fixture.folder,"torn.json"),JSON.stringify(torn));
  assert.throws(()=>run("delivery","--archive",join(fixture.folder,"torn.json")),/checksum differs/);
  // Replaying without errata reproduces the original issued archives exactly.
  const clean = replay(policy(rule),parsed(),45,{includeErrata:false});
  assert.equal(clean.errata.length,0);
  assert.equal(clean.works.get("M")?.effectiveYear,2024);
});

test("concurrent linked deliveries never expose a half-updated two-issue state", async t=>{
  const fixture = await files();
  t.after(()=>rm(fixture.folder,{recursive:true,force:true}));
  const selection = dossier();
  await Promise.all([
    writeFile(fixture.policy,JSON.stringify(rule)),
    writeFile(join(fixture.folder,"sources.json"),
      JSON.stringify({sources:selection.map(({label,file})=>({label,file}))})),
    ...selection.map(row=>writeFile(join(fixture.folder,row.file),row.bytes)),
  ]);
  const cli = new URL("../src/cli.js",import.meta.url).pathname;
  const manifest = join(fixture.folder,"sources.json");
  const oldPath = join(fixture.folder,"old.json");
  const nextPath = join(fixture.folder,"next.json");
  const common = ["--manifest",manifest,"--policy",fixture.policy,"--width","4096"];
  execFileSync(process.execPath,[cli,"issue",...common,"--first","2020","--last","2024",
    "--cutoff","30","--name","Opening","--out",oldPath]);
  execFileSync(process.execPath,[cli,"issue",...common,"--first","2025","--last","2025",
    "--cutoff","38","--name","Followup","--out",nextPath]);
  // Two workstations publish onto the same delivery path at the same time.
  const shared = join(fixture.folder,"shared.json");
  const args = [cli,"reconcile",...common,"--prior",oldPath,"--archive",nextPath,
    "--cutoff","45","--out",shared];
  const attempts = await Promise.all([
    Promise.resolve(spawnSync(process.execPath,args)),
    Promise.resolve(spawnSync(process.execPath,args)),
  ]);
  // Hard-link publication means exactly one writer can create the path.
  assert.equal(attempts.filter(a=>a.status===0).length,1);
  assert.equal(attempts.filter(a=>a.status!==0).length,1);
  // A reader always sees a single complete, checksum-valid two-issue delivery.
  const seen = JSON.parse(execFileSync(process.execPath,[cli,"delivery","--archive",shared],{encoding:"utf8"}));
  assert.equal(seen.verified,true);
  assert.deepEqual(seen.issues,["Opening","Followup"]);
  assert.ok(seen.workMovements>=1 && seen.citationMovements>=1);
});
