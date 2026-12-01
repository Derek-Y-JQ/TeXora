'use strict';
const fsSync=require('node:fs');
const fs=fsSync.promises;
const path=require('node:path');
const { readTextFile } = require('./encoding');
const { resolveMagicRoot, resolveMagicRootChain } = require('./magic-comments');
const { stripLatexComments } = require('./fsops');
const EXT=/\.(tex|ltx|sty|cls|bib|md|txt|pdf)$/i;
function canonicalPath(p){
 const resolved=path.resolve(p);
 try{return fsSync.realpathSync(resolved);}catch{return resolved;}
}
function isContainedAncestorTex(cand,full,maxDepth=6){
 if(!cand||!full||!/\.(tex|ltx)$/i.test(cand))return false;
 const lexCandDir=path.dirname(path.resolve(cand));
 if(path.dirname(lexCandDir)===lexCandDir)return false;
 const lexFull=path.resolve(full);
 const lexRel=path.relative(lexCandDir,lexFull);
 if(!lexRel||lexRel==='..'||lexRel.startsWith('..'+path.sep)||path.isAbsolute(lexRel))return false;
 const lexRelDir=path.dirname(lexRel);
 const lexDepth=lexRelDir==='.'?0:lexRelDir.split(path.sep).filter(Boolean).length;
 if(lexDepth>maxDepth)return false;
 const realCand=canonicalPath(cand);
 if(!/\.(tex|ltx)$/i.test(realCand))return false;
 const realFull=canonicalPath(full);
 const realCandDir=path.dirname(realCand);
 if(path.dirname(realCandDir)===realCandDir)return false;
 const rel=path.relative(realCandDir,realFull);
 if(!rel||rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel))return false;
 const relDir=path.dirname(rel);
 const depth=relDir==='.'?0:relDir.split(path.sep).filter(Boolean).length;
 return depth<=maxDepth;
}
function launchTargets(args,cwd=process.cwd()){
 const targets=[];
 for(let i=0;i<args.length;i++){
  const a=args[i];
  if(a==='--project'||a==='--open'){if(args[i+1])targets.push(path.resolve(cwd,args[++i]));}
  else if(a.startsWith('--project=')||a.startsWith('--open='))targets.push(path.resolve(cwd,a.slice(a.indexOf('=')+1)));
  else if(!a.startsWith('-')&&a!=='open'&&(EXT.test(a)||path.isAbsolute(a)&&! /\.(exe|js|mjs|cjs)$/i.test(a)))targets.push(path.resolve(cwd,a));
 }
 return [...new Set(targets)];
}
async function resolveOpenTarget(target){
 const full=path.resolve(target),stat=await fs.stat(full);
 if(stat.isDirectory())return {kind:'project',root:full,file:''};
 if(/\.pdf$/i.test(full))return {kind:'pdf',file:full};
 if(!EXT.test(full))throw Error('暂不支持此文件类型');
 let root=path.dirname(full);
 // Honor explicit TeX root directives, then find the nearest ancestor entry point.
 if(/\.(tex|ltx)$/i.test(full)){
  const readHead=async (f,maxBytes=65536)=>(await readTextFile(f,{maxBytes})).text;
  const head=await readHead(full,65536);
  const realFull=canonicalPath(full);
  const guardedReadHead=(f)=>{
   if(canonicalPath(f)!==realFull&&!isContainedAncestorTex(f,full,6))return Promise.resolve('');
   return readHead(f,16384);
  };
  const magicRoot=await resolveMagicRootChain(full,guardedReadHead,5);
  if(magicRoot&&isContainedAncestorTex(magicRoot,full,6))return {kind:'source',root:path.dirname(magicRoot),file:full,rootFile:magicRoot};
  const strippedHead=stripLatexComments(head);
  const subfile=strippedHead.match(/\\documentclass\s*\[([^\]]+)\]\s*\{subfiles\}/);
  if(subfile){
   const cand=resolveMagicRoot(full,subfile[1].trim());
   if(cand&&isContainedAncestorTex(cand,full,6))return {kind:'source',root:path.dirname(cand),file:full,rootFile:cand};
  }
  const isSubfilesClass=/\\documentclass(?:\s*\[[^\]]*\])?\s*\{subfiles\}/.test(strippedHead);
  if(/\\documentclass\b/.test(strippedHead)&&!isSubfilesClass)return {kind:'source',root,file:full,rootFile:full};
  const preferred=['main.tex','root.tex','thesis.tex','paper.tex','document.tex','master.tex','book.tex'];
  for(let dir=root,depth=0;depth<6;depth++,dir=path.dirname(dir)){
   for(const name of preferred){
    const main=path.join(dir,name);
    if(!isContainedAncestorTex(main,full,6))continue;
    const text=stripLatexComments(await readHead(main,65536).catch(()=>''));
    if(/\\documentclass\b/.test(text)&&!/\\documentclass(?:\s*\[[^\]]*\])?\s*\{subfiles\}/.test(text))return {kind:'source',root:dir,file:full,rootFile:main};
   }
   if(depth>0){
    const entries=await fs.readdir(dir,{withFileTypes:true}).catch(()=>[]);
    const relNoExt=path.relative(dir,full).replace(/\\/g,'/').replace(/\.(tex|ltx)$/i,'');
    const escaped=relNoExt.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    const includeRe=new RegExp('\\\\(?:input|include|subfile)\\s*\\{\\s*(?:\\./)?'+escaped+'(?:\\.(?:tex|ltx))?\\s*\\}');
    const roots=[];
    for(const e of entries){
     if(!e.isFile()||!/\.(tex|ltx)$/i.test(e.name))continue;
     const main=path.join(dir,e.name);
     const text=stripLatexComments(await readHead(main,65536).catch(()=>''));
     if(!/\\documentclass\b/.test(text)||/\\documentclass(?:\s*\[[^\]]*\])?\s*\{subfiles\}/.test(text))continue;
     const includesTarget=includeRe.test(text);
     roots.push({main,includesTarget,score:(includesTarget?100:0)+(text.includes('\\begin{document}')?10:0)+(text.match(/\\(?:input|include|subfile)\b/g)||[]).length});
    }
    if(roots.length){
     roots.sort((a,b)=>b.score-a.score);
     if(roots[0].includesTarget||roots.length===1)return {kind:'source',root:dir,file:full,rootFile:roots[0].main};
    }
   }
   if(path.dirname(dir)===dir)break;
  }
 }
 return {kind:'source',root,file:full};
}
module.exports={launchTargets,resolveOpenTarget};
