/// <reference types="vite/client" />
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {convexTest} from 'convex-test';
import {convexToJson,type GenericValidator,type Value} from 'convex/values';
import {expect,it} from 'vitest';
import schema from './schema';
import {api} from './_generated/api';
import type {QueryCtx} from './_generated/server';
import {explain,explanationValidator,type Explanation} from './explain';
import {SUPPORTED_SHELL_GRAMMAR} from './_shellGrammar';
import {EXECUTING_WRAPPER_SWITCHES} from './_shellWrappers';
import {SHELL_BUILTINS} from './_commandConventions';
import {generateCases,wrappers} from '../scripts/explain-differential/cases.mjs';
import truth from './fixtures/explain-differential.json';
const modules=import.meta.glob('./**/*.ts');
// The most documents one explain call may read.
const DOCUMENTS_READ=66;
// convex-test's default databaseQueries limit (DEFAULT_TRANSACTION_LIMITS in
// convex-test/dist/transactionMetrics.js, not exported).
const DATABASE_QUERIES=4096;
// Every PERIOD-th line of a shard also goes through the public query.
const PERIOD=100;
// One test file per shard, so vitest checks them on separate workers. Line i
// belongs to shard i%SHARDS; each shard keeps its own coverage and samples.
export const SHARDS=4;
const deepFreeze=<T,>(value:T):T=>{if(value&&typeof value==='object'&&!Object.isFrozen(value)) {Object.freeze(value);Object.values(value).forEach(deepFreeze);}return value;};

export const differential=(shard:number)=>it(`differential: target facts require actual GNU marker execution for every generated line (shard ${shard+1} of ${SHARDS})`,async()=>{
 // A missing or extra shard file would drop lines or check them twice.
 expect(Object.keys(import.meta.glob('./explainDifferential.*.test.ts')).sort()).toEqual(Array.from({length:SHARDS},(_,n)=>`./explainDifferential.${n+1}.test.ts`));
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
 // Every line runs through the explain query's registered handler, the
 // internal reference that convex-test and Convex's invokeQuery both call, so
 // this path cannot drift from the deployed one (and throws if it moves).
 const handler=(explain as unknown as {_handler:(ctx:QueryCtx,args:{cmd:string;distro:'debian'})=>Promise<Explanation>})._handler;
 // Nothing writes after seeding, so each distinct read runs once as a
 // convex-test query through the real schema index; identical reads replay
 // that result, frozen so the handler cannot alter a shared reply. A read's
 // key is its whole call chain in Convex's value encoding. Documents count per
 // line as convex-test's documentsRead does: one per document returned; and
 // queries as its databaseQueries does: one per query or get. A read this
 // reader does not model throws.
 type Steps=unknown[][];
 type Chain={[method:string]:(...args:unknown[])=>Chain};
 const encode=(value:unknown):unknown=>Array.isArray(value)?value.map(encode):value===undefined?{$undefined:null}:convexToJson(value as Value);
 const replay=(ctx:QueryCtx,[[source,...args],...chain]:Steps)=>source==='get'
  ?(ctx.db.get as (...args:unknown[])=>Promise<unknown>)(...args)
  :chain.reduce((q,[method,...rest])=>method==='withIndex'?q.withIndex(rest[0],(r:Chain)=>(rest[1] as Steps).reduce((r,[op,...bound])=>r[op as string](...bound),r)):q[method as string](...rest),ctx.db.query(args[0] as 'manPages') as unknown as Chain);
 const replies=new Map<string,Promise<unknown>>();
 let documents=0,queries=0,reads=new Set<string>();
 const read=async(steps:Steps)=>{
  const key=JSON.stringify(encode(steps));
  reads.add(key);
  queries++;
  let reply=replies.get(key);
  if(!reply) {reply=t.query(ctx=>replay(ctx,steps) as unknown as Promise<unknown>).then(deepFreeze);replies.set(key,reply);}
  const value=await reply;
  documents+=Array.isArray(value)?value.length:value===null?0:1;
  return value;
 };
 // As Convex's IndexRangeBuilderImpl: immutable and single-use, and the range
 // is the one the callback returns.
 class Range {
  used=false;
  constructor(private readonly ops:Steps) {}
  consume() {if(this.used) throw new Error('IndexRangeBuilder has already been used!');this.used=true;return this.ops;}
  private next(op:string,field:string,value:unknown) {return new Range([...this.consume(),[op,field,value]]);}
  eq(field:string,value:unknown) {return this.next('eq',field,value);}
  gt(field:string,value:unknown) {return this.next('gt',field,value);}
  gte(field:string,value:unknown) {return this.next('gte',field,value);}
  lt(field:string,value:unknown) {return this.next('lt',field,value);}
  lte(field:string,value:unknown) {return this.next('lte',field,value);}
 }
 type Query={withIndex:(index:string,range?:(q:Range)=>Range)=>Query;order:(order:string)=>Query;take:(n:number)=>Promise<unknown>;first:()=>Promise<unknown>;unique:()=>Promise<unknown>;collect:()=>Promise<unknown>};
 // As in Convex, a table's query initializer is reusable and every query
 // after it takes exactly one operator.
 const query=(steps:Steps,reusable=false):Query=>{
  let used=false;
  const add=<T,>(step:unknown[],next:(steps:Steps)=>T)=>{if(used) throw new Error('A query can only be chained once');used=!reusable;return next([...steps,step]);};
  return {
   withIndex:(index,range=q=>q)=>{const r:unknown=range(new Range([]));if(!(r instanceof Range)) throw new Error('withIndex needs the range its callback returns');return add(['withIndex',index,r.consume()],query);},
   order:order=>add(['order',order],query),
   take:n=>add(['take',n],read),first:()=>add(['first'],read),unique:()=>add(['unique'],read),collect:()=>add(['collect'],read),
  };
 };
 const reader={db:{get:(...args:unknown[])=>read([['get',...args]]),query:(table:string)=>query([['query',table]],true)}} as unknown as QueryCtx;
 // A result's shape is the set of its node shapes, array elements merged: a
 // node's path with what return validation checks there (an object's class
 // and keys, a value's type, or a literal's value). Validation is the
 // conjunction of those checks and every union in the validator is told apart
 // by one node (null, object or literal), so lines of one shape validate
 // alike, and sampling each shape covers every line.
 const literals=new Set<string>();
 const walk=(validator:GenericValidator,path:string):void=>{
  if(validator.kind==='literal') literals.add(path);
  else if(validator.kind==='union') validator.members.forEach(member=>walk(member,path));
  else if(validator.kind==='array') walk(validator.element,`${path}[]`);
  else if(validator.kind==='object') for(const [field,inner] of Object.entries(validator.fields)) walk(inner,`${path}.${field}`);
 };
 walk(explanationValidator,'');
 // Slots cache each path's children and number its node shapes, and reuse
 // the last object shape seen there; that keeps this cheap across 125,002
 // lines.
 type Slot={path:string;literal:boolean;fields:Map<string,Slot>;items:Slot|null;shapes:Map<string,number>;proto:unknown;keys:string[];keysId:number};
 const slot=(path:string):Slot=>({path,literal:literals.has(path),fields:new Map(),items:null,shapes:new Map(),proto:undefined,keys:[],keysId:-1});
 let nodeShapes=0;
 const id=(at:Slot,local:string)=>{let n=at.shapes.get(local);if(n===undefined) at.shapes.set(local,n=nodeShapes++);return n;};
 const shape=(value:unknown,at:Slot,out:number[]):void=>{
  if(Array.isArray(value)) {out[id(at,'array')]=1;const next=at.items??=slot(`${at.path}[]`);for(const item of value) shape(item,next,out);return;}
  if(value===null||typeof value!=='object') {out[id(at,at.literal?`${typeof value} ${value}`:value===null?'null':typeof value)]=1;return;}
  const keys=Object.keys(value),proto=Object.getPrototypeOf(value);
  let same=at.proto===proto&&at.keys.length===keys.length;
  for(let k=0;same&&k<keys.length;k++) same=at.keys[k]===keys[k];
  if(!same) {at.proto=proto;at.keys=keys;at.keysId=id(at,`${proto===null?'null':proto===Object.prototype?'Object':String(proto?.constructor?.name??'non-plain')} ${JSON.stringify(keys)}`);}
  out[at.keysId]=1;
  for(const field of keys) {let next=at.fields.get(field);if(!next) at.fields.set(field,next=slot(`${at.path}.${field}`));shape((value as Record<string,unknown>)[field],next,out);}
 };
 const root=slot('');
 const counts={lines:0,ran:0,targetFacts:0,truePositives:0,falsePositives:0,falseNegatives:0};
 const failures:Array<{cmd:string;ran:boolean;diagnostics:string[]}>=[];
 const overRead:Array<{cmd:string;documents:number;queries:number}>=[];
 let maxDocuments=0,maxQueries=0;
 // Public-query sample: every PERIOD-th line, each line that reads more
 // documents or makes more queries than any before it, and the first line
 // (generator order) to make each distinct read, result shape, diagnostic or
 // destructive fact, or to reach each category or command word with each
 // target, oracle outcome and fact outcome.
 const covered=new Set<string>();
 const sample:Array<{cmd:string;result:Explanation;documents:number;queries:number}>=[];
 // convex-test makes these throw inside a query; the handler runs outside one.
 const forbidden=['fetch','setTimeout','clearTimeout','setInterval','clearInterval'] as const,globals=globalThis as Record<string,unknown>,saved=forbidden.map(name=>globals[name]);
 forbidden.forEach(name=>{globals[name]=()=>{throw new Error(`\`${name}\` is not supported in Convex queries or mutations.`);};});
 try {
  for(let i=shard;i<cases.length;i+=SHARDS) {
   const c=cases[i],ran=(bits[i>>3]&(1<<(i&7)))!==0;
   counts.lines++;
   documents=0;queries=0;reads=new Set();
   const result=await handler(reader,{cmd:c.cmd,distro:'debian'});
   const peak=documents>maxDocuments||queries>maxQueries;
   maxDocuments=Math.max(maxDocuments,documents);maxQueries=Math.max(maxQueries,queries);
   if(documents>DOCUMENTS_READ||queries>DATABASE_QUERIES) overRead.push({cmd:c.cmd,documents,queries});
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
   const nodes:number[]=[];
   shape(result,root,nodes);
   const keys=[...reads,`shape ${Object.keys(nodes)}`,`category ${c.category} ${outcome}`,...result.diagnostics.map(d=>`diagnostic ${d}`)];
   for(const stage of result.stages) {
    for(const note of stage.destructive) keys.push(`fact ${note.description}`);
    for(const token of stage.tokens) if(token.kind==='command') keys.push(`command ${token.value} ${outcome}`);
   }
   if((i-shard)/SHARDS%PERIOD===0||peak||keys.some(key=>!covered.has(key))) {keys.forEach(key=>covered.add(key));sample.push({cmd:c.cmd,result,documents,queries});}
  }
 } finally {forbidden.forEach((name,k)=>{globals[name]=saved[k];});}
 if(process.env.BM_DIFFERENTIAL_REPORT) writeFileSync(`${process.env.BM_DIFFERENTIAL_REPORT}.${shard+1}`,JSON.stringify({counts,failures},null,2));
 console.info('GNU differential:',JSON.stringify(counts));
 expect(failures.slice(0,40),JSON.stringify(failures.slice(0,40),null,2)).toEqual([]);
 expect(counts.falsePositives).toBe(0);
 expect(counts.lines).toBe(Math.ceil((cases.length-shard)/SHARDS));
 expect(overRead.slice(0,40),`more than ${DOCUMENTS_READ} documents or ${DATABASE_QUERIES} queries`).toEqual([]);
 // The deployed path: argument/return validation, serialization and the
 // enforced limits. Output must match, and so must the documents and queries
 // the public query reads, its handler's own reads included (a nested
 // runQuery's reads fold into the caller's metrics).
 for(const {cmd,result,documents,queries} of sample) {
  expect(await t.query(api.explain.explain,{cmd,distro:'debian'}),cmd).toStrictEqual(result);
  expect(await t.query(async ctx=>{await ctx.runQuery(api.explain.explain,{cmd,distro:'debian'});const metrics=await ctx.meta.getTransactionMetrics();return [metrics.documentsRead.used,metrics.databaseQueries.used];}),cmd).toEqual([documents,queries]);
 }
 console.info('GNU differential public-query sample:',JSON.stringify({lines:sample.length,distinctReads:replies.size,maxDocumentsRead:maxDocuments,maxDatabaseQueries:maxQueries}));
},600_000);
