import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
export type Lang = 'en' | 'bn';
const KEY = 'ecomate.platform.lang';
const BN: Record<string,string> = {
  Overview:'ওভারভিউ', Inbox:'ইনবক্স', Tenants:'টেন্যান্ট', Leads:'লিড', Billing:'বিলিং', Plans:'প্ল্যান', Features:'ফিচার',
  Pricing:'প্রাইসিং', 'Rate cards':'রেট কার্ড', Margin:'মার্জিন', 'What-if':'হোয়াট-ইফ', Approvals:'অনুমোদন',
  Platform:'প্ল্যাটফর্ম', Domains:'ডোমেইন', Usage:'ব্যবহার', Metrics:'মেট্রিকস', 'Add-ons':'অ্যাড-অন',
  Website:'ওয়েবসাইট', Landing:'ল্যান্ডিং', Media:'মিডিয়া', 'Case studies':'কেস স্টাডি', Blog:'ব্লগ',
  'Client Reviews':'ক্লায়েন্ট রিভিউ', Administration:'অ্যাডমিনিস্ট্রেশন', Settings:'সেটিংস', Users:'ইউজার', Audit:'অডিট',
  Profile:'প্রোফাইল', 'Change password':'পাসওয়ার্ড বদলান', Theme:'থিম', System:'সিস্টেম', Dark:'ডার্ক', Light:'লাইট',
  Language:'ভাষা', Status:'স্ট্যাটাস', 'All OK':'সব ঠিক আছে', Unavailable:'পাওয়া যাচ্ছে না',
  'Checking…':'চেক হচ্ছে…', 'Sign out':'সাইন আউট', 'Account menu':'অ্যাকাউন্ট মেনু', Search:'খুঁজুন',
};
const Ctx = createContext<{lang:Lang; setLang:(l:Lang)=>void; t:(s:string)=>string}>({lang:'en',setLang:()=>{},t:(s)=>s});
export function LanguageProvider({children}:{children:ReactNode}){
  const [lang,setLangState]=useState<Lang>(()=>{try{return localStorage.getItem(KEY)==='bn'?'bn':'en'}catch{return 'en'}});
  const setLang=useCallback((l:Lang)=>{setLangState(l);try{localStorage.setItem(KEY,l)}catch{}},[]);
  useEffect(()=>{document.documentElement.lang=lang==='bn'?'bn':'en';document.documentElement.dataset.lang=lang},[lang]);
  const t=useCallback((s:string)=>lang==='bn'?(BN[s]??s):s,[lang]);
  return <Ctx.Provider value={{lang,setLang,t}}>{children}</Ctx.Provider>;
}
export const useLanguage=()=>useContext(Ctx);
