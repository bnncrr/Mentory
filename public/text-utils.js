export function escapeHtml(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
export function decodeHtmlEntities(s){const decoder=document.createElement('textarea');decoder.innerHTML=String(s??'').replaceAll('<','&lt;').replaceAll('>','&gt;');return decoder.value;}
export const learningRecordAddress=(courseId,recordId)=>'#records/'+encodeURIComponent(courseId)+'/'+encodeURIComponent(recordId);
export function boardPageTitle(page,fallback=''){
  const title=page?.title||fallback;
  return /^recovered-[a-f0-9]{32}-/.test(page?.id??'')?title.replace(/^本机草稿 · /,'找回的笔迹 · '):title;
}

export function omitReadingMarkers(text) {
  const marker=/^[ \t]*<!--\s*(?:MENTORY|MINDALONG):(?:AGREEMENT:v\d+|MANAGED:(?:START|END)|CATALOG:(?:START|END)|MANUAL:START)\s*-->[ \t]*$/;
  let fence;
  return String(text??'').split(/(?<=\n)/u).filter(chunk=>{
    const line=chunk.replace(/\r?\n$/u,'');
    const run=/^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if(fence){
      if(run && run[1][0]===fence[0] && run[1].length>=fence.length && !run[2].trim())fence=undefined;
      return true;
    }
    if(run)fence=run[1];
    return !marker.test(line);
  }).join('');
}

const formulaSymbols={times:'×',cdot:'·',div:'÷',pm:'±',le:'≤',leq:'≤',ge:'≥',geq:'≥',neq:'≠',
  approx:'≈',infty:'∞',alpha:'α',beta:'β',gamma:'γ',theta:'θ',pi:'π',Delta:'Δ',sum:'∑',int:'∫'};
function plainFormula(value) {
  return value.replace(/\\(?:dfrac|tfrac|frac)\s*\{([^{}]*)\}\s*\{([^{}]*)\}/gu,'($1)/($2)')
    .replace(/\\sqrt\s*\{([^{}]*)\}/gu,'√($1)')
    .replace(/\\([a-zA-Z]+)\b/gu,(_,name)=>formulaSymbols[name]??'')
    .replace(/[{}]/gu,'').trim()||'公式';
}
export function formatTopicPreview(text) {
  return String(text??'')
    .replace(/\\\[([\s\S]*?)\\\]|\\\(([\s\S]*?)\\\)|(?<!\\)\$\$([\s\S]*?)(?<!\\)\$\$|(?<![\\$])\$([^\n$]+)(?<!\\)\$(?![\d$])/gu,
      (_,display,inline,block,dollar)=>plainFormula(display??inline??block??dollar))
    .replace(/(?:\\(?:dfrac|tfrac|frac|sqrt)\b|\\(?:begin|end)\{)[^\n]*$/gu,'公式')
    .replace(/!?\[([^\]\n]+)\]\([^\n)]+\)/gu,'$1')
    .replace(/^(?:[ \t]*>\s*|[ \t]*#{1,6}\s+)/gmu,'')
    .replace(/([*`~])\1+|(?<![\w])_([^_\n]+)_(?![\w])/gu,(_,mark,emphasis)=>emphasis??'')
    .replace(/[`]/gu,'').replace(/\s+/gu,' ').trim();
}
