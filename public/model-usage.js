import {escapeHtml as esc} from './text-utils.js';

export const usageHtml=`<section class="model-usage" aria-label="模型用量">
  <div class="usage-filters">
    <label class="field">时间<select name="usage-period"><option value="7">近 7 天</option><option value="30">近 30 天</option><option value="all">全部时间</option></select></label>
    <label class="field">对话<select name="usage-contact"><option value="">所有老师与群</option></select></label>
    <label class="field">模型<select name="usage-model"><option value="">全部模型</option></select></label>
  </div>
  <div data-usage-report aria-live="polite">正在读取模型用量…</div>
  <details class="notebook-inherited"><summary>统计范围</summary><p data-usage-scope></p></details>
</section>`;

const number=new Intl.NumberFormat('zh-CN');
const fmt=value=>number.format(value);

function since(period){
  if(period==='all')return '';
  const date=new Date();
  date.setDate(date.getDate()-Number(period)+1);
  return [date.getFullYear(),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0')].join('-');
}

export async function bindUsage({host,signal, api}){
  const root=host.querySelector('.model-usage'),report=root.querySelector('[data-usage-report]');
  const period=root.querySelector('[name="usage-period"]'),contact=root.querySelector('[name="usage-contact"]'),model=root.querySelector('[name="usage-model"]');
  try{
    const data=await api('/api/settings/model-usage');
    if(!root.isConnected)return;
    const names=new Map(data.contacts.map(c=>[c.id,[c.course,c.name].filter(Boolean).join(' · ')]));
    const classrooms=[...new Set(data.buckets.map(row=>row.contact))].sort((a,b)=>(names.get(a)||a).localeCompare(names.get(b)||b,'zh-CN'));
    for(const id of classrooms)contact.add(new Option(names.get(id)||'原课堂',id));
    for(const id of [...new Set(data.buckets.map(row=>row.model))].sort())model.add(new Option(id,id));
    const native=data.source==='native';
    root.querySelector('[data-usage-scope]').textContent=native
      ? '按本机日期统计已完成的对话，群里各成员分别计轮。输入包含缓存读取与写入，输出包含思考过程。此页统计对话用量。'
      : '统计此学习空间已保存的对话。部分较早记录未包含完整 token 数据。输入包含缓存读取与写入，输出包含思考过程。';
    function render(){
      const start=since(period.value);
      const rows=data.buckets.filter(r=>(!start||r.day && r.day>=start)&&(!contact.value||r.contact===contact.value)&&(!model.value||r.model===model.value));
      const sum=k=>rows.reduce((n,row)=>n+row[k],0);
      const recorded=sum('recorded'),missing=sum('missing');
      const metrics=recorded?`<dl class="usage-metrics"><div><dt>输入 token</dt><dd>${fmt(sum('input'))}</dd></div><div><dt>输出 token</dt><dd>${fmt(sum('output'))}</dd></div><div><dt>已记录轮次</dt><dd>${fmt(recorded)}</dd></div></dl>`:
        `<p class="usage-empty">${missing?'当前筛选范围内的对话尚未包含 token 明细。':data.buckets.length?'这个范围内还没有对话用量记录。':'还没有模型用量记录。完成一次对话后可以在这里查看。'}</p>`;
      const gaps=missing?`<p class="notebook-hint">另有 ${fmt(missing)} 轮对话未返回 token 统计，未计入合计。</p>`:'';
      const skipped=data.unreadable?`<p class="notebook-hint">本机有 ${fmt(data.unreadable)} 个历史会话暂时无法读取。</p>`:'';
      const byModel=new Map();
      for(const row of rows){
        if(!row.recorded)continue;
        const current=byModel.get(row.model)||{input:0,output:0,recorded:0};
        current.input+=row.input;current.output+=row.output;current.recorded+=row.recorded;byModel.set(row.model,current);
      }
      let table='';
      if(byModel.size>1){
        const ordered=[...byModel].sort((a,b)=>(b[1].input+b[1].output)-(a[1].input+a[1].output));
        table='<table class="usage-table"><caption>按模型查看</caption><thead><tr><th>模型</th><th>输入</th><th>输出</th><th>轮次</th></tr></thead><tbody>'+
          ordered.map(([id,n])=>'<tr><th scope="row">'+esc(id)+'</th><td>'+fmt(n.input)+'</td><td>'+fmt(n.output)+'</td><td>'+fmt(n.recorded)+'</td></tr>').join('')+'</tbody></table>';
      }
      report.innerHTML=metrics+gaps+skipped+table;
    }
    root.addEventListener('change',render);render();
  }catch(error){report.textContent='用量暂时无法读取。'+error.message;}
}
