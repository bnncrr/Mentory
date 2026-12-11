import { materialPdf } from './material-pdf.mjs';

export function journeyFixture(name) {
  const minimal=name==='minimal';
  const names=minimal ? ['灯塔观测'] : ['溪谷测量','园林计数','潮汐观察','短波实验'];
  const courses=names.map((name,index)=>{
    const values=[11+index*3,27+index*3];
    const topic='Measure-'+(minimal?'L':'Q')+'-'+(index+1);
    const question=topic+': Find the mean of '+values.join(' and ')+'.';
    const distractor=topic+'-Background: record signals from a separate experiment.';
    const page=minimal?3:1;
    const file={name:topic+'.pdf',bytes:materialPdf(page===1?[question,distractor]:[distractor,topic+'-Notes: spare observations.',question])};
    return {name,teacherName:'记录老师 '+(index+1),file,page,question,distractor,values};
  });
  const target=courses.at(-1);
  const [left,right]=target.values;
  return {courses,target,problemTitle:target.name+'原题练习',
    intro:'我正在学'+names.join('、')+'，这周准备先练习记录和比较。我希望先自己写第一步，再请老师指点。请建课。',
    archive:'请把随消息传的讲义按下面的对应关系归到各课。\n'+courses.map(course=>course.file.name+' 对应 '+course.name).join('\n'),
    openProblem:'请读我引用的这一页，把完整题面写到黑板上，先让我试第一步。',
    firstStep:'我先把两次观测相加，'+left+' + '+right+' = '+(left+right)+'。',
    nextStep:'下次根据观测次数，用合计值求平均值。',
    resume:'请继续上一小步，先说我上次做到了哪里。'};
}
