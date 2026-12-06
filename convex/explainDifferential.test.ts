/// <reference types="vite/client" />
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {convexTest} from 'convex-test';
import {expect,it} from 'vitest';
import schema from './schema';
import {api} from './_generated/api';
import type {QueryCtx} from './_generated/server';
import {resolveExplanation,type Explanation} from './explain';
import {SUPPORTED_SHELL_GRAMMAR} from './_shellGrammar';
import {EXECUTING_WRAPPER_SWITCHES} from './_shellWrappers';
import {SHELL_BUILTINS} from './_commandConventions';
import {generateCases,wrappers} from '../scripts/explain-differential/cases.mjs';
import truth from './fixtures/explain-differential.json';
const modules=import.meta.glob('./**/*.ts');
// The most documents one explain call may read.
const DOCUMENTS_READ=66;
const deepFreeze=<T,>(value:T):T=>{if(value&&typeof value==='object'&&!Object.isFrozen(value)) {Object.freeze(value);Object.values(value).forEach(deepFreeze);}return value;};

it('differential: target facts require actual GNU marker execution for every generated line',async()=>{
 const cases=generateCases();
 expect(cases.length).toBe(truth.count);
 expect(createHash('sha256').update(JSON.stringify(cases)).digest('hex')).toBe(truth.casesSha256);
 expect(createHash('sha256').update(readFileSync('scripts/explain-differential/cases.mjs')).digest('hex')).toBe(truth.generatorSha256);
 expect(wrappers.map(w=>w.name).filter(n=>n!=='external-time').sort()).toEqual(Object.keys(SUPPORTED_SHELL_GRAMMAR.wrappers).sort());
 const bits=Buffer.from(truth.ranBits,'base64');
 const t=convexTest({schema,modules,transactionLimits:{documentsRead:DOCUMENTS_READ}});
 // Every modeled option/builtin gets metadata: missing manuals must not hide
 // an admission error. The real query still resolves release pointers/indexes.
 await t.run(async ctx=>{
  const releaseId=await ctx.db.insert('datasetReleases',{datasetReleaseId:'differential',locale:'en',distro:'debian',imageRef:'fixture',imageDigest:'fixture',ingestedAt:'2026-10-29',pageCount:100});
  await ctx.db.insert('activeReleases',{releaseId,datasetReleaseId:'differential',locale:'en',distro:'debian',stage:'prod',activatedAt:'now'});
  for(const name of new Set([...Object.keys(SUPPORTED_SHELL_GRAMMAR.wrappers),...SHELL_BUILTINS,'bash','rm','truncate','find'])) {
   const pageId=await ctx.db.insert('manPages',{releaseId,datasetReleaseId:'differential',externalId:name,locale:'en',distro:'debian',name,section:'1',sitemapPage:0,title:name,description:`Manual for ${name}`,sourcePath:name,contentSha256:name,hasParseWarnings:false});
   const required=SUPPORTED_SHELL_GRAMMAR.wrappers[name]??[];
   const optional=SUPPORTED_SHELL_GRAMMAR.optionalWrapperArguments[name]??[];
   const switches=EXECUTING_WRAPPER_SWITCHES[name]??[];
   const extra=name==='truncate'?['-s']:name==='find'?['-maxdepth','-exec','-execdir','-ok','-okdir']:[];
   for(const flag of new Set([...required,...optional,...switches,...extra])) {
    const takesArgument=required.includes(flag)||optional.includes(flag)||extra.includes(flag);
    await ctx.db.insert('manPageOptionFlags',{releaseId,pageId,nameNorm:name,section:'1',flag,flags:flag+(takesArgument?' VALUE':''),anchorId:flag.slice(1),takesArgument,argumentOptional:optional.includes(flag)});
   }
   if(name==='bash') for(const syntax of ['assignment','redirect','quoting','list','pipeline']) await ctx.db.insert('manPageSymbols',{releaseId,pageId,name,section:'1',title:name,description:name,kind:'shell',term:`shell:${syntax}`,termNorm:`shell:${syntax}`,anchorId:syntax,excerpt:syntax});
  }
 });
 // Every line runs through resolveExplanation, the explain query's whole
 // handler. Nothing writes after seeding, so each distinct read runs once as a
 // convex-test query through the real schema index; identical reads replay
 // that result, frozen so the resolver cannot alter a shared reply. Documents
 // count per line as convex-test's documentsRead does: one per document
 // returned.
 const replies=new Map<string,Promise<unknown>>();
 let documents=0,reads=new Set<string>();
 const read=async(key:string,real:(ctx:QueryCtx)=>Promise<unknown>)=>{
  reads.add(key);
  let reply=replies.get(key);
  if(!reply) {reply=t.query(ctx=>real(ctx)).then(deepFreeze);replies.set(key,reply);}
  const value=await reply;
  documents+=Array.isArray(value)?value.length:value===null?0:1;
  return value;
 };
 type Range={eq:(field:string,value:unknown)=>Range};
 type Indexed={withIndex:(index:string,range:(q:Range)=>Range)=>{take:(n:number)=>Promise<unknown>;first:()=>Promise<unknown>;unique:()=>Promise<unknown>}};
 const db={
  get:(...args:string[])=>read(`get ${args.join(' ')}`,ctx=>(ctx.db.get as (...args:string[])=>Promise<unknown>)(...args)),
  query:(table:string):Indexed=>({withIndex:(index,range)=>{
   const eqs:Array<[string,unknown]>=[];
   const recorder:Range={eq:(field,value)=>{eqs.push([field,value]);return recorder;}};
   range(recorder);
   const key=`${table} ${index} ${JSON.stringify(eqs)}`;
   const real=(ctx:QueryCtx)=>(ctx.db.query(table as 'manPages') as unknown as Indexed).withIndex(index,q=>eqs.reduce((q,[field,value])=>q.eq(field,value),q));
   return {take:n=>read(`${key} take ${n}`,ctx=>real(ctx).take(n)),first:()=>read(`${key} first`,ctx=>real(ctx).first()),unique:()=>read(`${key} unique`,ctx=>real(ctx).unique())};
  }}),
 };
 const reader={db} as unknown as QueryCtx;
 const counts={lines:cases.length,ran:0,targetFacts:0,truePositives:0,falsePositives:0,falseNegatives:0};
 const failures:Array<{cmd:string;ran:boolean;diagnostics:string[]}>=[];
 const overRead:Array<{cmd:string;documents:number}>=[];
 let maxDocuments=0;
 // Public-query sample: every 1,000th line, plus the first line (generator
 // order) to make each distinct read, token kind, stage relation or
 // diagnostic, or to reach each category or command word with each target,
 // oracle outcome and fact outcome.
 const covered=new Set<string>();
 const sample:Array<{cmd:string;result:Explanation;documents:number}>=[];
 for(let i=0;i<cases.length;i++) {
  const c=cases[i],ran=(bits[i>>3]&(1<<(i&7)))!==0;
  documents=0;reads=new Set();
  const result=await resolveExplanation(reader,{cmd:c.cmd,distro:'debian'});
  maxDocuments=Math.max(maxDocuments,documents);
  if(documents>DOCUMENTS_READ) overRead.push({cmd:c.cmd,documents});
  const targetFact=c.target==='rm'?'rm deletes files.':'truncate changes file sizes; a size of 0 empties a file.';
  // Overwrite facts concern shell redirection, not the target executable;
  // the differential oracle here specifically proves rm/truncate admission.
  const emitted=result.stages.some(stage=>stage.destructive.some(note=>note.description===targetFact));
  if(ran) counts.ran++;
  if(emitted) counts.targetFacts++;
  if(ran&&emitted) counts.truePositives++;
  if(ran&&!emitted) counts.falseNegatives++;
  if(!ran&&emitted) {counts.falsePositives++;failures.push({cmd:c.cmd,ran,diagnostics:result.diagnostics});}
  const outcome=`${c.target} ${ran} ${emitted}`;
  const keys=[...reads,`category ${c.category} ${outcome}`,...result.diagnostics.map(d=>`diagnostic ${d}`)];
  for(const stage of result.stages) {
   keys.push(`relation ${stage.relation}`);
   for(const token of stage.tokens) {keys.push(`token ${token.kind}`);if(token.kind==='command') keys.push(`command ${token.value} ${outcome}`);}
  }
  if(i%1000===0||keys.some(key=>!covered.has(key))) {keys.forEach(key=>covered.add(key));sample.push({cmd:c.cmd,result,documents});}
 }
 if(process.env.BM_DIFFERENTIAL_REPORT) writeFileSync(process.env.BM_DIFFERENTIAL_REPORT,JSON.stringify({counts,failures},null,2));
 console.info('GNU differential:',JSON.stringify(counts));
 expect(failures.slice(0,40),JSON.stringify(failures.slice(0,40),null,2)).toEqual([]);
 expect(counts.falsePositives).toBe(0);
 expect(overRead.slice(0,40),`more than ${DOCUMENTS_READ} documents read`).toEqual([]);
 // The deployed path: argument/return validation, serialization and the
 // enforced documentsRead limit. Output and document count must match.
 for(const {cmd,result,documents} of sample) {
  expect(await t.query(api.explain.explain,{cmd,distro:'debian'}),cmd).toStrictEqual(result);
  expect(await t.query(async ctx=>{await resolveExplanation(ctx,{cmd,distro:'debian'});return (await ctx.meta.getTransactionMetrics()).documentsRead.used;}),cmd).toBe(documents);
 }
 console.info('GNU differential public-query sample:',JSON.stringify({lines:sample.length,distinctReads:replies.size,maxDocumentsRead:maxDocuments}));
},600_000);
