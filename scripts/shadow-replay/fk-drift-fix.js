'use strict';
/* FK drift fix (Boss order 2026-12-19): staging tenant DB still has
 * Employee_betterAuthUserId_fkey -> legacy better_auth_users, though
 * migration 20261207160000 drops it. Idempotent: check, drop if present,
 * verify gone. Owner DATABASE_URL only; refuse ecomate_app. */
async function main(){
  const url=process.env.DATABASE_URL;
  if(!url){console.error('EVIDENCE FAIL fk-drift DATABASE_URL missing');process.exit(1);}
  let username=''; try{username=decodeURIComponent(new URL(url).username||'');}catch(e){}
  if(username==='ecomate_app'){console.error('EVIDENCE FAIL fk-drift REFUSED ecomate_app');process.exit(1);}
  const {Pool}=require('pg');
  const pool=new Pool({connectionString:url,max:1});
  const c=await pool.connect();
  try{
    const who=await c.query(`SELECT current_user AS u, current_database() AS db`);
    console.log('EVIDENCE fk-drift-start '+JSON.stringify(who.rows[0]));
    const q=`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conname='Employee_betterAuthUserId_fkey' AND conrelid='"Employee"'::regclass`;
    let r=await c.query(q);
    console.log('EVIDENCE fk-drift-before '+JSON.stringify(r.rows));
    if(r.rows.length){
      await c.query(`ALTER TABLE "Employee" DROP CONSTRAINT "Employee_betterAuthUserId_fkey"`);
      console.log('EVIDENCE fk-drift-dropped true');
    } else console.log('EVIDENCE fk-drift-dropped false already-absent');
    r=await c.query(q);
    console.log('EVIDENCE fk-drift-after '+JSON.stringify(r.rows));
    if(r.rows.length){console.log('EVIDENCE FAIL fk-drift still present');process.exit(2);}
    console.log('EVIDENCE DONE PASS fk-drift');
  } finally { c.release(); await pool.end(); }
}
main().catch(e=>{console.error('EVIDENCE FAIL fk-drift '+String(e&&e.message||e));process.exit(1);});
