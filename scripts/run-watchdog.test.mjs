import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const script=fileURLToPath(new URL("./run-watchdog.sh",import.meta.url));
for (const fixture of [
  {name:"healthy exits silently",body:'{"ok":true}',curlExit:0,status:0,calls:1},
  {name:"unhealthy payload reports only after retry",body:'{"ok":false}',curlExit:0,status:1,calls:2},
  {name:"transport error reports only after retry",body:'',curlExit:22,status:1,calls:2},
  {name:"HTML is not proof of health",body:'<html>ok</html>',curlExit:0,status:1,calls:2},
]) test(fixture.name,()=>{
  const root=mkdtempSync(path.join(tmpdir(),"neo-watchdog-test-"));
  try {
    writeFileSync(path.join(root,"curl"),'#!/bin/sh\nprintf x >> "$COUNT_FILE"\nprintf "%s" "$FIXTURE_BODY"\nexit "$FIXTURE_EXIT"\n',{mode:0o700});
    writeFileSync(path.join(root,"sleep"),"#!/bin/sh\nexit 0\n",{mode:0o700});
    const count=path.join(root,"count");
    const result=spawnSync("/bin/sh",[script],{encoding:"utf8",env:{...process.env,PATH:root+":"+process.env.PATH,COUNT_FILE:count,FIXTURE_BODY:fixture.body,FIXTURE_EXIT:String(fixture.curlExit)},timeout:5000});
    assert.equal(result.status,fixture.status);
    assert.equal(result.stdout,"");
    assert.equal(result.stderr,fixture.status===0?"":"BGHL_HEALTH_PROBE_FAILED_TWICE\n");
    assert.equal(readFileSync(count,"utf8").length,fixture.calls);
  } finally { rmSync(root,{recursive:true,force:true}); }
});
