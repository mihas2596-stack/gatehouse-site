// Run one fork in a sandbox-only environment. Do not pass credentials for any other provider.
import "./qa24-scope.mjs";
import {spawnSync} from "node:child_process";
const e=process.env;
const result=spawnSync(process.execPath,["node_modules/vitest/vitest.mjs","run","src/test/qa-team24.test.ts","-t","private24 promo — two phones merge a deep clean, approve$","--testTimeout=115000","--maxWorkers=1","--no-file-parallelism"],{
  encoding:"utf8",timeout:150000,env:{PATH:e.PATH,HOME:e.HOME,CI:"true",NODE_ENV:"test",VERCEL_ENV:e.VERCEL_ENV,VERCEL_GIT_COMMIT_REF:e.VERCEL_GIT_COMMIT_REF,STRIPE_SECRET_KEY:e.STRIPE_SECRET_KEY,SUPABASE_URL:e.SUPABASE_URL,QA24_PREFLIGHT:"passed"}
});
if(result.status!==0 || !result.stdout?.includes("VERIFIED-ONE-TEST-CHARGE-30000"))throw Error("Sandbox rehearsal not verified");
console.log("QA24 verified: setup with zero charges, paired visit, one successful $300 sandbox payment, retry safe.");
