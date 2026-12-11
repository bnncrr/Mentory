import { escapeHtml } from './text-utils.js';

// Math is isolated before Markdown parses escapes/underscores. Code stays opaque.
const escaped = (text, at) => { let count=0; for(let i=at-1;i>=0&&text[i]==='\\';i--)count++; return count%2===1; };
function closeAt(text, delimiter, start, singleLine=false) {
  let at=start;
  while((at=text.indexOf(delimiter,at))!==-1) {
    if(singleLine&&/[\r\n]/.test(text.slice(start,at)))return -1;
    if(!escaped(text,at))return at;
    at+=delimiter.length;
  }
  return -1;
}
const numericRatio=/^\d+(?:\.\d+)?(?:\s*:\s*\d+(?:\.\d+)?)+$/;
function inlineMathLooksValid(tex) {
  if(!tex||tex.trim()!==tex||/[\r\n]/.test(tex))return false;
  // Ordinary currency and prose ("$5 and $10", "价格$5与$10") remain text.
  const withoutText=tex.replace(/\\(?:text|textrm|textnormal|textbf|textit)\s*\{[^{}]*\}/g,'x');
  if(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(withoutText))return false;
  if(/^\d[\d.,]*\s+[A-Za-z]{2,}(?:\s|$)/.test(tex))return false;
  // Ratios may contain only numbers and colons, as in $1:1:1$.
  if(numericRatio.test(tex))return true;
  return /[A-Za-z\\=^_{}+*/|<>()\[\]-]/.test(tex)||/^[-+]?\d+(?:\.\d+)?$/.test(tex);
}
function plausiblePartialDollar(text) {
  const trimmed=text.trim();
  if(!trimmed||/^\d[\d.,]*(?:\s|$)/.test(trimmed))return false;
  return /[A-Za-z\\=^_{}+*/|<>()\[\]-]/.test(trimmed)&&!/[\r\n\p{Script=Han}]/u.test(trimmed.replace(/\\text\{[^}]*\}?/g,''));
}
const MATH_ENVIRONMENTS=new Set(['align','align*','alignat','alignat*','aligned','alignedat','equation','equation*','gather','gather*','gathered','split','cases','dcases','matrix','pmatrix','bmatrix','Bmatrix','vmatrix','Vmatrix','smallmatrix','array']);
function environmentEnd(source,name,start){let depth=1;const pattern=/\\(begin|end)\{([^}]+)\}/g;pattern.lastIndex=start;let match;while((match=pattern.exec(source))){if(match[2]!==name||escaped(source,match.index))continue;depth+=match[1]==='begin'?1:-1;if(depth===0)return pattern.lastIndex;}return -1;}
export function isolateMath(source,{streaming=false}={}) {
  source=String(source??'');let output='',i=0;const formulas=[];const prefix=`MENTORYMATH${crypto.randomUUID().replaceAll('-','').toUpperCase()}`;
  const keep=(tex,display,raw,pending=false,invalid=false)=>{const token=`${prefix}X${formulas.length}END`;formulas.push({token,tex,display,raw,pending,invalid});output+=token;};
  while(i<source.length) {
    if(i===0||source[i-1]==='\n') {
      if(/^(?: {4}|\t)/.test(source.slice(i))){const end=source.indexOf('\n',i);const to=end===-1?source.length:end+1;output+=source.slice(i,to);i=to;continue;}
      const fence=source.slice(i).match(/^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n|$)/);
      if(fence) {
        const character=fence[1][0],length=fence[1].length,start=i+fence[0].length;
        const closing=new RegExp(`^ {0,3}${character}{${length},}[^\\S\\r\\n]*(?:\\r?\\n|$)`,'gm');
        closing.lastIndex=start;const end=closing.exec(source);const to=end?end.index+end[0].length:source.length;
        output+=source.slice(i,to);i=to;continue;
      }
    }
    if(source[i]==='`'&&!escaped(source,i)) {
      const run=source.slice(i).match(/^`+/)[0];let end=source.indexOf(run,i+run.length);
      while(end!==-1&&(source[end-1]==='`'||source[end+run.length]==='`'))end=source.indexOf(run,end+run.length);
      if(end!==-1){output+=source.slice(i,end+run.length);i=end+run.length;continue;}
    }
    if(source.startsWith('\\begin{',i)&&!escaped(source,i)){const match=source.slice(i).match(/^\\begin\{([^}]+)\}/);if(match&&MATH_ENVIRONMENTS.has(match[1])){const end=environmentEnd(source,match[1],i+match[0].length);if(end!==-1){const raw=source.slice(i,end);keep(raw,true,raw);i=end;continue;}keep('',true,source.slice(i),streaming,!streaming);i=source.length;continue;}}
    let open='',close='',display=false;
    if(!escaped(source,i)) {
      if(source.startsWith('\\[',i)){open='\\[';close='\\]';display=true;}
      else if(source.startsWith('\\(',i)){open='\\(';close='\\)';}
      else if(source.startsWith('$$',i)){open='$$';close='$$';display=true;}
      else if(source[i]==='$'&&source[i+1]!=='$'&&source[i-1]!=='$'&&!/\s/.test(source[i+1]||' ')){open='$';close='$';}
    }
    if(open) {
      const start=i+open.length,end=closeAt(source,close,start,open==='$');
      if(end!==-1) {
        const tex=source.slice(start,end);
        if(open!=='$'||(inlineMathLooksValid(tex)&&!/^\d/.test(source[end+1]||''))) {const to=end+close.length;keep(tex,display,source.slice(i,to));i=to;continue;}
      } else if(open!=='$'||plausiblePartialDollar(source.slice(start))) {
        keep('',display,source.slice(i),streaming,!streaming);i=source.length;continue;
      }
    }
    output+=source[i++];
  }
  return {text:output,formulas};
}
function renderFormula(formula, katex=globalThis.katex, interactive=true) {
  if(formula.pending)return `<span class="math-pending${formula.display?' math-display-pending':''}" aria-label="公式正在书写"><span></span>公式正在书写</span>`;
  if(!katex)return `<span class="math-loading" data-math-loading>公式资源正在载入…</span>`;
  // Ratios written with dollars were literal text in older board selections.
  const dollarRatio=!formula.display&&formula.raw.startsWith('$')&&numericRatio.test(formula.tex);
  try {
    if(formula.invalid)throw new Error('公式缺少闭合定界符');
    const controls=interactive ? ` role="button" tabindex="0" title="放大公式并查看 LaTeX" data-tex="${escapeHtml(formula.tex)}"` : '';
    const rendered=katex.renderToString(formula.tex,{displayMode:formula.display,throwOnError:true,trust:false,strict:'ignore',output:'htmlAndMathml'});
    return `<span class="mindalong-math${formula.display?' mindalong-math-display':''}"${controls}${dollarRatio?' data-dollar-ratio':''}>${rendered}</span>`;
  } catch {
    if(!interactive)return `<code class="math-invalid">${escapeHtml(formula.raw)}</code>`;
    return `<span class="math-invalid" role="note"><span>这条公式暂未排好，可以请老师修正。</span> <button type="button" class="math-source-toggle" aria-expanded="false">查看原式</button><code class="math-source-original" hidden>${escapeHtml(formula.raw)}</code></span>`;
  }
}
export function codeBlockHtml(source,lang=''){
  const language=String(lang||'').split(/\s/)[0].toLowerCase();
  let code=escapeHtml(source),matched=false;
  if(language&&globalThis.hljs?.getLanguage(language)){
    try{code=globalThis.hljs.highlight(source,{language,ignoreIllegals:true}).value;matched=true;}catch{}
  }
  const label=language||'代码';
  return `<figure class="code-block"><figcaption><span>${escapeHtml(label)}</span><button type="button" class="code-copy" data-code-source="${escapeHtml(encodeURIComponent(source))}" aria-label="复制代码">复制</button></figcaption><pre tabindex="0" aria-label="${escapeHtml(label)}代码，可横向滚动"><code class="hljs${matched?' language-'+escapeHtml(language):''}">${code}</code></pre></figure>`;
}
export function enhanceCodeBlocks(element){
  for(const pre of element.querySelectorAll('pre')){
    if(pre.closest('.code-block,.math-invalid'))continue;
    const code=pre.querySelector('code'),classes=code?.className||pre.className||'',language=classes.match(/(?:language|lang)-([\w+-]+)/)?.[1]||'';
    const template=document.createElement('template');template.innerHTML=codeBlockHtml(code?.textContent??pre.textContent,language);pre.replaceWith(template.content);
  }
}
// In unspaced East Asian prose a quotation mark or a closing parenthesis
// belongs to the phrase on its own side of **. Extend the flanking test;
// markdown-it still owns the pairing, nesting, escapes, links and code spans.
const cjkWord = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const punctuation = /[\p{P}\p{S}]/u;
const cjkPunctuation = /[\u3001-\u3030\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65“”‘’]/u;
function cjkBoundary(word, mark) {
  return cjkWord.test(word) && punctuation.test(mark) || /[\p{L}\p{N}]/u.test(word) && cjkPunctuation.test(mark);
}
function enableCjkStrong(engine) {
  const StandardState = engine.inline.State;
  engine.inline.State = class extends StandardState {
    scanDelims(start, canSplitWord) {
      const scan = super.scanDelims(start, canSplitWord);
      if (scan.length !== 2 || this.src[start] !== '*') return scan;
      const left = this.src[start - 1] || ' ';
      const right = this.src[start + 2] || ' ';
      scan.can_open ||= cjkBoundary(left, right);
      scan.can_close ||= cjkBoundary(right, left);
      return scan;
    }
  };
}
// Older lessons occasionally contain a standalone TeX power in running prose.
// Match at the caret, after Markdown has handled escapes and code spans. Only
// claim a one-letter or numeric base and a braced numeric exponent.
function barePower(state,silent) {
  if (silent || state.src[state.pos] !== '^' || state.linkLevel || state.env.allowBarePowers === false) return false;
  const exponent = /^\^\{[+-]?\d+(?:\/\d+)?\}/.exec(state.src.slice(state.pos,state.posMax))?.[0];
  if (!exponent) return false;
  const base = /(?:\d+(?:\.\d+)?|[A-Za-z])$/.exec(state.pending)?.[0];
  if (!base) return false;
  const start = state.pos - base.length;
  const before = state.src[start-1] || ' ';
  const after = state.src[state.pos+exponent.length] || ' ';
  const boundary = /[\s\p{Script=Han}（），。！？；：「」『』【】《》、,;!?"'()*]/u;
  if (!boundary.test(before) || !(boundary.test(after) || after === '.' && !/[\w/]/.test(state.src[state.pos+exponent.length+1] || ' '))) return false;
  // Dotted, slash-separated and query components of plain-text URLs stay
  // intact even when they contain parentheses or other punctuation.
  if (/(?:[\w+.-]+:\/\/|www\.)[^\s<>]*$/i.test(state.src.slice(0,start))) return false;
  state.pending = state.pending.slice(0,-base.length);
  state.push('lesson_power','',0).content = base + exponent;
  state.pos += exponent.length;
  return true;
}
const markdownEngines=new WeakMap();
function markdownEngine(factory=globalThis.markdownit){
  if(!factory)return null;
  if(markdownEngines.has(factory))return markdownEngines.get(factory);
  const markdown=factory({html:false,linkify:true,breaks:true,typographer:false,highlight:codeBlockHtml});
  enableCjkStrong(markdown);
  markdown.inline.ruler.before('emphasis','lesson_power',barePower);
  markdown.renderer.rules.lesson_power=(tokens,index,options,env)=>renderFormula({tex:tokens[index].content,raw:tokens[index].content,display:false},env.katex,env.interactive);
  markdown.renderer.rules.fence=(tokens,index,options)=>options.highlight(tokens[index].content,tokens[index].info)+'\n';
  markdown.renderer.rules.code_block=(tokens,index,options)=>options.highlight(tokens[index].content,'')+'\n';
  // Substitute rendered math only in text tokens. Attribute values such as
  // image descriptions and link titles must stay plain text.
  markdown.renderer.rules.text=(tokens,index,options,env)=>{
    const text=escapeHtml(tokens[index].content);
    return env.pattern ? text.replace(env.pattern,token=>renderFormula(env.formulas.get(token),env.katex,env.interactive)) : text;
  };
  const oldLink=markdown.renderer.rules.link_open;
  markdown.renderer.rules.link_open=(tokens,index,options,env,self)=>{
    if(!env.interactive)return '';
    const href=env.resolveUrl?.(tokens[index].attrGet('href'));
    if(href)tokens[index].attrSet('href',href);
    tokens[index].attrSet('target','_blank');tokens[index].attrSet('rel','noreferrer noopener');
    return oldLink?oldLink(tokens,index,options,env,self):self.renderToken(tokens,index,options);
  };
  markdown.renderer.rules.link_close=(tokens,index,options,env,self)=>env.interactive ? self.renderToken(tokens,index,options) : '';
  const image=markdown.renderer.rules.image;
  markdown.renderer.rules.image=(tokens,index,options,env,self)=>{
    const src=env.resolveUrl?.(tokens[index].attrGet('src'));
    if(src)tokens[index].attrSet('src',src);
    return image(tokens,index,options,env,self);
  };
  markdownEngines.set(factory,markdown);
  return markdown;
}
export function renderMarkdown(source,{streaming=false,inline=false,interactive=true,allowBarePowers=true,resolveUrl,factory,katex=globalThis.katex}={}) {
  const math=isolateMath(source,{streaming});
  const engine=markdownEngine(factory), formulas=new Map(math.formulas.map(f=>[f.token,f]));
  const safePattern=formulas.size ? new RegExp(math.formulas[0].token.split('X')[0]+'X[0-9]+END','g') : null;
  const fallback=()=>escapeHtml(math.text).replaceAll('\n','<br>');
  let html=engine ? engine[inline ? 'renderInline' : 'render'](math.text,{pattern:safePattern,formulas,allowBarePowers,katex,interactive,resolveUrl}) : inline ? fallback() : `<p>${fallback()}</p>`;
  if(safePattern)html=html.replace(safePattern,token=>engine?escapeHtml(formulas.get(token).raw):renderFormula(formulas.get(token),katex,interactive));
  return html;
}
export function renderInlineMath(source,{streaming=false,katex=globalThis.katex}={}) {
  if(!katex || !/[\\$]/.test(source))return null;
  const math=isolateMath(source,{streaming});
  if(!math.formulas.length)return null;
  let html=escapeHtml(math.text);
  for(const formula of math.formulas)html=html.replaceAll(formula.token,()=>renderFormula(formula,katex));
  return html;
}
export const hasInlineMarkdown = text => text.includes('**') || text.includes('`') || text.includes('^{') || text.includes('\\*\\*');

export function typesetMathElement(element,{streaming=false,inlineMarkdown=false}={}) {
  if(!element)return;
  enhanceCodeBlocks(element);
  const nodes=[];
  const skip='pre,code,kbd,samp,script,style,textarea,select,svg,math,[contenteditable=true],.katex,.mindalong-math,.math-pending,.math-invalid,[data-lesson-inline]';
  const richText = text => inlineMarkdown && hasInlineMarkdown(text);
  const walker=document.createTreeWalker(element,NodeFilter.SHOW_TEXT,{acceptNode(node){
    const parent=node.parentElement;
    return !parent || parent.closest(skip) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
  }});
  while(walker.nextNode()){
    const node=walker.currentNode;
    if(/[\\$]/.test(node.data) || richText(node.data)) nodes.push(node);
  }
  for(const node of nodes){
    if(richText(node.data) && markdownEngine()){
      const span=document.createElement('span');
      span.dataset.lessonInline='';
      span.innerHTML=renderMarkdown(node.data,{streaming,inline:true,allowBarePowers:!node.parentElement?.closest('a')});
      if (!span.querySelector('strong,em,s,code,.mindalong-math,.math-pending,.math-invalid') && span.textContent === node.data) continue;
      node.replaceWith(span);
      continue;
    }
    const html=renderInlineMath(node.data,{streaming});
    if(html==null)continue;
    const template=document.createElement('template');template.innerHTML=html;node.replaceWith(template.content);
  }
}
export async function copyCode(button) {
  const source=decodeURIComponent(button.dataset.codeSource||'');
  const label=button.textContent, accessible=button.getAttribute('aria-label') || label;
  try {
    if(navigator.clipboard?.writeText)await navigator.clipboard.writeText(source);
    else {const area=document.createElement('textarea');area.value=source;area.style.cssText='position:fixed;left:-9999px;top:0';document.body.append(area);area.select();const copied=document.execCommand('copy');area.remove();if(!copied)throw new Error('复制未成功');}
    button.textContent='已复制';button.setAttribute('aria-label','代码已复制');setTimeout(()=>{button.textContent=label;button.setAttribute('aria-label',accessible)},1800);return source;
  }catch{button.textContent='请选中代码复制';return null;}
}
let installed=false;
function openFormula(target) {
  if(target.closest('.board-drawing,a,button,.math-reader') || window.getSelection()?.toString())return;
  const dialog=document.createElement('dialog');
  dialog.className='math-reader';
  dialog.setAttribute('aria-label','公式阅读');
  const tex=target.dataset.tex,formula=globalThis.katex.renderToString(tex,{displayMode:true,throwOnError:false,trust:false,strict:'ignore'});
  dialog.innerHTML=`<header><h2>公式阅读</h2><button type="button" class="modal-close" aria-label="关闭公式阅读">×</button></header><div class="enlarged-equation">${formula}</div><details><summary>LaTeX 原式</summary><pre>${escapeHtml(tex)}</pre></details><div class="modal-actions"><button type="button" class="secondary-button copy-tex">复制 LaTeX</button></div>`;
  dialog.querySelector('.copy-tex').onclick=async event=>{
    const button=event.currentTarget;button.dataset.codeSource=encodeURIComponent(tex);
    await copyCode(button);
  };
  dialog.querySelector('.modal-close').onclick=()=>dialog.close();
  dialog.addEventListener('click',event=>{if(event.target===dialog)dialog.close();});
  dialog.addEventListener('close',()=>{dialog.remove();target.focus({preventScroll:true});},{once:true});
  document.body.append(dialog);dialog.showModal();
}
export function installCodeCopy(){if(installed)return;installed=true;
  document.addEventListener('keydown',event=>{if(['Enter',' '].includes(event.key)&&event.target.matches('.mindalong-math[data-tex]')){event.preventDefault();openFormula(event.target);}});
  document.addEventListener('click',event=>{const formula=event.target.closest('.mindalong-math[data-tex]');if(formula)openFormula(formula);});
document.addEventListener('click',event=>{const button=event.target.closest('.code-copy');if(button)copyCode(button);const toggle=event.target.closest('.math-source-toggle');if(toggle){const source=toggle.nextElementSibling;source.hidden=!source.hidden;toggle.setAttribute('aria-expanded',String(!source.hidden));toggle.textContent=source.hidden?'查看原式':'收起原式';}});}
