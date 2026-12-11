import {parentDirectory, sortEntries} from './material-index.js';

const marker = globalThis.document?.querySelector('meta[name="mentory-showcase"]');
export const showcase = Boolean(marker);
export const showcaseNotice = '当前为在线只读展厅，安装本地版即可自由对话与学习';
export const copyrightNotice = '出于资料版权保护，在线只读展厅仅展示课程资料目录与学习记录，原文件未公开；安装本地版导入你自己的资料即可完整阅读与引用。';
let manifest;
let published;
let mediaFiles;

export function showcaseKey(url) {
  const query = new URLSearchParams(url.search);
  query.sort();
  return url.pathname + (query.size ? '?' + query : '');
}

function staticUrl(value) {
  if (typeof value !== 'string' || !/^\/showcase-data\/[\w./-]+$/.test(value) || value.includes('..'))
    throw Error('展厅资源地址无效。');
  return value;
}

function readManifest() {
  return manifest ??= fetch(staticUrl(marker.content), {redirect:'error'}).then(response => {
    if (!response.ok) throw Error('展厅清单暂时无法打开。');
    return response.json().then(value=>{
      published=value;
      mediaFiles=new Set(Object.values(value.media));
      return value;
    });
  });
}

export function showcaseMedia(address) {
  if(!showcase || !address)return address;
  const url=new URL(address,location.href);
  if(url.origin!==location.origin)return '';
  if(isProtectedPath(url.pathname))return url.pathname+url.hash;
  const direct=published?.media?.[showcaseKey(url)];
  if(direct)return staticUrl(direct)+url.hash;
  return /^\/showcase-data\/media\/[a-f0-9]{64}\.[a-z\d]+$/.test(url.pathname) ? url.pathname+url.hash : '';
}

const isProtectedPath = pathname => /^\/showcase-source\/[a-f0-9]{64}$/.test(pathname);

export function showCopyrightNotice() {
  let dialog=document.querySelector('#showcase-copyright');
  if(!dialog){
    dialog=document.createElement('dialog');
    dialog.id='showcase-copyright';
    dialog.setAttribute('aria-labelledby','showcase-copyright-title');
    const title=document.createElement('h2');
    title.id='showcase-copyright-title';
    title.textContent='原件仅在本地版阅读';
    const copy=document.createElement('p');
    copy.textContent=copyrightNotice;
    const close=document.createElement('button');
    close.type='button';
    close.className='ui-control ui-control--primary';
    close.textContent='知道了';
    close.onclick=()=>dialog.close();
    dialog.append(title,copy,close);
    document.body.append(dialog);
  }
  if(!dialog.open)dialog.showModal();
}

export function bindShowcaseCopyright() {
  if(!showcase)return;
  const open=event=>{
    const item=event.target.closest('[data-showcase-protected],a[href^="/showcase-source/"]');
    if(!item)return;
    event.preventDefault();
    event.stopImmediatePropagation();
    showCopyrightNotice();
  };
  document.addEventListener('click',open,true);
  document.addEventListener('auxclick',open,true);
}

function browse(tree, query) {
  const directories = tree.folders.map(folder => folder.path);
  const known = new Set(directories);
  let path = query.get('path') || '';
  while (path && !known.has(path)) path = parentDirectory(path);
  const needle = (query.get('query') || '').trim().toLocaleLowerCase();
  const matches = value => value.toLocaleLowerCase().includes(needle);
  const folders = tree.folders.filter(folder => needle ? matches(folder.path) : parentDirectory(folder.path) === path);
  const files = tree.files.filter(file => needle ? [file.path,...(file.sourcePaths || [])].some(matches) : file.folder === path).sort(sortEntries);
  const total = folders.length + files.length;
  const start = Math.min(total, Math.max(0, Math.floor(Number(query.get('offset')) || 0)));
  const end = start + 60;
  return {path, revision:tree.revision, directories:['',...directories], folders:folders.slice(start,end),
    files:files.slice(Math.max(0,start-folders.length), Math.max(0,end-folders.length)), total, more:end<total};
}

export async function showcaseFetch(input, init) {
  const method = (init.method ?? input?.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD')
    return Response.json({error:showcaseNotice}, {status:405, headers:{Allow:'GET, HEAD'}});
  const missing = () => method === 'HEAD' ? new Response(null,{status:404}) :
    Response.json({error:'展厅没有这项资料。'}, {status:404});
  const url = new URL(input?.url ?? input, location.href);
  if (url.origin !== location.origin) return missing();
  if (isProtectedPath(url.pathname)) return method === 'HEAD' ? new Response(null,{status:451}) :
    Response.json({error:copyrightNotice,code:'SHOWCASE_SOURCE_WITHHELD'},{status:451});
  const {routes, directories} = await readManifest();
  const directory = Object.hasOwn(directories,url.pathname) && directories[url.pathname];
  if (directory) {
    const response = await fetch(staticUrl(directory), {method,signal:init.signal,redirect:'error'});
    if (!response.ok || method === 'HEAD') return response;
    return Response.json(browse(await response.json(),url.searchParams));
  }
  const key = showcaseKey(url);
  if(/^\/showcase-data\/media\/[a-f0-9]{64}\.[a-z\d]+$/.test(url.pathname) &&
    mediaFiles.has(url.pathname))
    return fetch(url.pathname,{method,signal:init.signal,headers:init.headers,redirect:'error'});
  if (!Object.hasOwn(routes,key)) return missing();
  const target = routes[key];
  if (typeof target !== 'string') return missing();
  return fetch(staticUrl(target), {method,signal:init.signal,headers:init.headers,redirect:'error'});
}
