'use client';
import React, { useMemo, useState } from 'react';
import Link from 'next/link';
import { addOnMonthlyCost, featureLabel, formatBdt, planMonthlyCost, PLAN_HIGHLIGHTS, type PublicAddOn, type PublicPlan } from '@/lib/plans';

const ADVANCE = [{months:1,label:'Monthly',free:0},{months:12,label:'12 mo · 1 free',free:1},{months:24,label:'24 mo · 2 free',free:2}];
export function PricingBuilder({plans, addOns}:{plans:PublicPlan[];addOns:PublicAddOn[]}){
  const sorted=[...plans].sort((a,b)=>a.sortOrder-b.sortOrder);
  const [orders,setOrders]=useState(1000);
  const [planId,setPlanId]=useState(sorted[1]?.id??sorted[0]?.id);
  const [picked,setPicked]=useState<Set<string>>(new Set());
  const [advance,setAdvance]=useState(0);
  const plan=sorted.find(p=>p.id===planId)??sorted[0];
  const best=useMemo(()=>sorted.reduce((b,p)=>planMonthlyCost(p,orders)<planMonthlyCost(b,orders)?p:b,sorted[0]),[sorted,orders]);
  if(!plan) return <p style={{padding:40}}>Pricing is being updated. Please check back shortly.</p>;
  const modules=addOns.filter(a=>(a.price??0)>0);
  const monthly=planMonthlyCost(plan,orders)+modules.filter(a=>picked.has(a.id)).reduce((s,a)=>s+addOnMonthlyCost(a),0);
  const adv=ADVANCE[advance];
  const total=monthly*(adv.months-adv.free);
  const trial=Math.max(0,...sorted.map(p=>p.trialDays));
  return <div className="pr-wrap">
    <style>{`.pr-wrap{max-width:1180px;margin:0 auto;padding:48px 20px 120px;color:var(--mk-tx)} .pr-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:16px} .pr-card{border:1px solid var(--mk-bd);border-radius:6px;padding:20px;background:var(--mk-s1)} .pr-card.sel{border-color:var(--mk-ac);box-shadow:0 0 0 1px var(--mk-ac)} .pr-seg{display:inline-flex;border:1px solid var(--mk-bd);border-radius:999px;padding:3px;gap:2px} .pr-seg button{border:0;background:transparent;color:var(--mk-mu);padding:5px 12px;border-radius:999px;cursor:pointer;font-size:13px} .pr-seg button.on{background:var(--mk-ac);color:#fff} input[type=range]{width:100%;accent-color:var(--mk-ac)} .pr-bar{position:sticky;bottom:0;background:var(--mk-s1);border-top:1px solid var(--mk-bd);padding:14px 20px;display:flex;gap:16px;align-items:center;justify-content:space-between;flex-wrap:wrap}`}</style>
    <h1 style={{fontSize:36,margin:'0 0 8px'}}>Pricing</h1>
    <p style={{color:'var(--mk-mu)',marginTop:0}}>Same core features in every plan. Only order credit differs. Orders never stop when credit ends — extra orders continue at your plan rate.</p>
    <div className="pr-card" style={{margin:'20px 0'}}>
      <label style={{fontWeight:600}}>Orders per month: {orders.toLocaleString()}</label>
      <input type="range" min={0} max={10000} step={10} value={orders} onChange={e=>setOrders(+e.target.value)} aria-label="Orders per month"/>
      <p style={{color:'var(--mk-mu)',fontSize:13,margin:0}}>Best value at this volume: <b>{best.name}</b> · {formatBdt(planMonthlyCost(best,orders))}/mo</p>
    </div>
    <div className="pr-grid">
      {sorted.map(p=><div key={p.id} className={`pr-card${p.id===plan.id?' sel':''}`} data-testid={`plan-${p.slug}`}>
        <p style={{fontWeight:700,margin:0}}>{p.name}{p.id===best.id&&<span className="mk-suggest">Best value</span>}</p>
        <p style={{fontSize:30,fontWeight:800,margin:'8px 0 0'}}>{formatBdt(p.baseFee??p.price??0)}<small style={{fontSize:14,color:'var(--mk-mu)'}}>/mo</small></p>
        <p style={{color:'var(--mk-mu)',fontSize:14,margin:'4px 0'}}>{(p.includedOrders??0).toLocaleString()} order credits · {p.perOrderRate!=null?`৳${p.perOrderRate}/extra order`:''}</p>
        <input type="range" min={0} max={10000} step={10} value={orders} onChange={e=>setOrders(+e.target.value)} aria-label={`${p.name} volume`}/>
        <p style={{fontSize:14}}>At {orders.toLocaleString()} orders: <b>{formatBdt(planMonthlyCost(p,orders))}/mo</b></p>
        <ul className="mk-check">{PLAN_HIGHLIGHTS.slice(0,4).map(h=><li key={h}>{h}</li>)}</ul>
        <details><summary>See all features</summary><ul className="mk-check">{p.features.map(f=><li key={f}>{featureLabel(f)}</li>)}</ul></details>
        <button className="mk-btn mk-btn-block" style={{marginTop:12}} onClick={()=>setPlanId(p.id)}>{p.id===plan.id?'Selected':'Choose this plan'}</button>
      </div>)}
    </div>
    {trial>0&&<div className="pr-card" style={{margin:'20px 0',display:'flex',justifyContent:'space-between',alignItems:'center',flexWrap:'wrap',gap:12}}>
      <span><b>Not sure yet?</b> Start with a {trial}-day free trial.</span>
      <Link href="/signup" className="mk-btn mk-btn-primary">Start free trial</Link></div>}
    <h2 style={{marginTop:36}}>Add modules</h2>
    <p style={{color:'var(--mk-mu)'}}>Storefront, Unified Inbox, POS, HR, Accounting and Landing Pages are separate modules — add only what you need.</p>
    <div className="pr-grid">
      {modules.map(a=><label key={a.id} className={`pr-card${picked.has(a.id)?' sel':''}`} style={{cursor:'pointer'}}>
        <input type="checkbox" checked={picked.has(a.id)} onChange={e=>setPicked(s=>{const n=new Set(s);e.target.checked?n.add(a.id):n.delete(a.id);return n;})}/> <b>{a.name}</b>
        <p style={{color:'var(--mk-mu)',fontSize:14}}>{a.description??''}</p>
        <p><b>{formatBdt(a.price??0)}</b> {a.interval==='YEARLY'?'/yr':a.interval==='ONE_TIME'?'one-time':'/mo'}</p>
      </label>)}
      {modules.length===0&&<p style={{color:'var(--mk-mu)'}}>Module pricing will appear here once published from the console.</p>}
    </div>
    <div className="pr-bar">
      <div className="pr-seg">{ADVANCE.map((a,i)=><button key={a.months} className={i===advance?'on':''} onClick={()=>setAdvance(i)}>{a.label}</button>)}</div>
      <div><b>{plan.name}</b> · {picked.size} module{picked.size===1?'':'s'} · <b>{formatBdt(monthly)}/mo</b>{adv.months>1&&<> · pay {formatBdt(total)} for {adv.months} months</>}</div>
      <span style={{display:'flex',gap:8}}><Link href="/signup" className="mk-btn">Free trial</Link><Link href="/signup" className="mk-btn mk-btn-primary">Buy now</Link></span>
    </div>
  </div>;
}
