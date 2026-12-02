import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { NeoTaskState } from "../src/process/neo-task-state.ts";

const moduleUrl = new URL("../src/process/neo-task-state.ts",import.meta.url).href;
function database(path) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS effects(id TEXT PRIMARY KEY)");
  return db;
}
const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms));
async function crashWorker(path, checkpoint) {
  const code = `
    import {DatabaseSync} from "node:sqlite";
    import {NeoTaskState} from ${JSON.stringify(moduleUrl)};
    const db=new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL");
    const s=new NeoTaskState(db,"old",200);
    if(s.claim("A")!=="claimed") throw Error("A not claimed");
    s.begin("A");
    db.prepare("INSERT INTO effects VALUES (?)").run("A1");
    if(!db.prepare("SELECT id FROM effects WHERE id='A1'").get()) throw Error("effect missing");
    if(process.argv[2]==="safe") s.checkpoint("A",{completed:["A1"]});
    console.log("CHECKPOINT_READY");
    setInterval(()=>{},1000);
  `;
  const child=spawn(process.execPath,["--input-type=module","-e",code,path,checkpoint?"safe":"uncertain"],{stdio:["ignore","pipe","pipe"]});
  const exit=once(child,"exit");
  let timer;
  try {
    await Promise.race([
      new Promise((resolve,reject)=>{
        let out="",err="";
        child.stdout.on("data",x=>{out+=x;if(out.includes("CHECKPOINT_READY"))resolve();});
        child.stderr.on("data",x=>err+=x);
        child.once("exit",code=>reject(Error("child exited before checkpoint: "+code+" "+err)));
        child.once("error",reject);
      }),
      new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("worker checkpoint timeout")),10000);}),
    ]);
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
    await exit;
  }
}
test("SIGKILL after verified step: A resumes before B, exact effects, no duplicates",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"neo-durable-"));
  const path=join(dir,"state.sqlite");
  const db=database(path);
  try {
    const s=new NeoTaskState(db,"new",200);
    s.enqueue("A",{objective:"deterministic A"});
    s.enqueue("B",{objective:"deterministic B"});
    await crashWorker(path,true);
    assert.equal(s.claim("B"),"waiting");
    await sleep(250);
    assert.equal(s.claim("B"),"waiting","expiry alone cannot steal");
    assert.deepEqual(s.recoverExpired(),{requeued:["A"],blocked:[]});
    assert.equal(s.claim("B"),"waiting");
    assert.equal(s.claim("A"),"claimed");
    assert.deepEqual(JSON.parse(s.get("A").checkpoint),{completed:["A1"]});
    s.begin("A");
    assert.ok(db.prepare("SELECT id FROM effects WHERE id='A1'").get());
    db.prepare("INSERT INTO effects VALUES (?)").run("A2");
    s.finish("A","COMPLETED",{verified:["A1","A2"]});
    assert.equal(s.claim("A"),"terminal");
    assert.equal(s.claim("B"),"claimed");
    s.begin("B");
    db.prepare("INSERT INTO effects VALUES (?)").run("B1");
    s.finish("B","COMPLETED",{verified:["B1"]});
    assert.deepEqual(db.prepare("SELECT id FROM effects ORDER BY id").all().map(x=>x.id),["A1","A2","B1"]);
    assert.equal(s.listOpen().length,0);
  } finally { db.close();rmSync(dir,{recursive:true,force:true}); }
});
test("SIGKILL inside uncertain effect: explicit BLOCKED, never replay",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"neo-uncertain-"));
  const path=join(dir,"state.sqlite");
  const db=database(path);
  try {
    const s=new NeoTaskState(db,"new",200);
    s.enqueue("A",{objective:"unknown effect"});
    s.enqueue("B",{objective:"independent B"});
    await crashWorker(path,false);
    assert.equal(s.claim("B"),"waiting");
    await sleep(250);
    assert.deepEqual(s.recoverExpired(),{requeued:[],blocked:["A"]});
    assert.equal(s.get("A").status,"BLOCKED");
    assert.equal(JSON.parse(s.get("A").receipt).reason,"PROCESS_INTERRUPTED_UNCERTAIN_EFFECTS");
    assert.equal(s.claim("A"),"terminal");
    assert.equal(db.prepare("SELECT count(*) AS n FROM effects").get().n,1);
    assert.equal(s.claim("B"),"claimed");
    s.finish("B","COMPLETED",{verified:true});
  } finally { db.close();rmSync(dir,{recursive:true,force:true}); }
});
test("same durable ID and active lease cannot be claimed twice",()=>{
  const db=new DatabaseSync(":memory:");
  try {
    const a=new NeoTaskState(db,"a",10),b=new NeoTaskState(db,"b",10);
    a.enqueue("A",{first:true},1,true);
    a.enqueue("A",{first:false},2);
    b.enqueue("B",{},3);
    assert.deepEqual(JSON.parse(a.get("A").descriptor),{first:true});
    assert.equal(a.claim("A",4),"claimed");
    a.begin("A",5);
    assert.equal(b.claim("B",100),"waiting");
    assert.equal(b.claim("A",100),"waiting");
    assert.throws(()=>b.finish("A","COMPLETED",{}),/NOT_PERSISTED/);
    a.finish("A","COMPLETED",{receipt:"original"});
    assert.equal(b.claim("A"),"terminal");
    assert.equal(b.claim("B"),"claimed");
  } finally {db.close();}
});


test("pending predecessor fences its dependent, independent work can progress, failed dependency never claims",()=>{
  const db=new DatabaseSync(":memory:");
  try {
    const s=new NeoTaskState(db,"owner");
    s.enqueue("A",{objective:"predecessor"},1,true);
    s.enqueue("B",{predecessor:"A"},2);
    s.enqueue("C",{},3);
    assert.equal(s.claim("B"),"waiting");
    assert.equal(s.claim("C"),"claimed");
    s.finish("C","COMPLETED",{});
    s.enqueue("A",{},4);
    assert.equal(s.claim("B"),"waiting");
    assert.equal(s.claim("A"),"claimed");
    s.begin("A");
    s.finish("A","BLOCKED",{reason:"uncertain"});
    assert.equal(s.claim("B"),"terminal");
    assert.equal(s.get("B").status,"BLOCKED");
    assert.equal(JSON.parse(s.get("B").receipt).reason,"PREDECESSOR_REQUIRES_RECONCILIATION");
  } finally {db.close();}
});

test("successful predecessor releases its successor exactly once",()=>{
  const db=new DatabaseSync(":memory:");
  try {
    const s=new NeoTaskState(db,"owner");
    s.enqueue("A",{},1,true);
    s.enqueue("B",{predecessor:"A"},2);
    assert.equal(s.claim("B"),"waiting");
    s.enqueue("A",{},3);
    assert.equal(s.claim("A"),"claimed");
    s.finish("A","COMPLETED",{});
    assert.equal(s.claim("B"),"claimed");
    s.finish("B","COMPLETED",{});
    assert.equal(s.claim("B"),"terminal");
  } finally {db.close();}
});
