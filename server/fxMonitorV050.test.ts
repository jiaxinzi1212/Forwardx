import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
test("V0.4 layouts and ten runtime rules through native compatibility API, permissions and history-safe management",()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),"fx-monitor-v050-"));
  try {
    const r=spawnSync(process.execPath,["--import","tsx","server/fxMonitorV050.fixture.ts"],{cwd:process.cwd(),encoding:"utf8",timeout:120000,
      env:{...process.env,DATABASE_TYPE:"sqlite",FORWARDX_TEST_DB:path.join(directory,"test.db"),FORWARDX_LOG_DIR:path.join(directory,"logs"),JWT_SECRET:crypto.randomBytes(32).toString("hex")}});
    assert.equal(r.status,0,r.stderr||r.stdout);assert.match(r.stdout,/"nativeBoundRuleEdges":10/);
  } finally {fs.rmSync(directory,{recursive:true,force:true});}
});
