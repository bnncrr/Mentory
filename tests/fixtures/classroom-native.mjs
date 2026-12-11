import {mkdir,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';

export const kinds=['slide','quiz','interactive','pbl'];
const pixel='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWPwjz75HwAE4wJzFe4r4wAAAABJRU5ErkJggg==';
const box=(id,type,left,top,width,height)=>({id,type,left,top,width,height,rotate:0});
function slide() {
  const grid=[['输入','读数'],['2','4'],['3','6']];
  return {type:'slide',canvas:{id:'slide-canvas',viewportSize:1000,viewportRatio:.5625,background:{color:'#f7f7fb'},elements:[
    {...box('title','text',50,20,880,70),content:'<p style="font-size:36px">观察输入变化</p>'},
    {...box('code','code',50,95,430,100),language:'python',lines:[{id:'line1',content:'print(2 * reading)'}],fontSize:26},
    {...box('table','table',510,95,430,140),data:grid.map((row,y)=>row.map((text,x)=>(
      {id:`cell-${y}-${x}`,rowspan:1,colspan:1,text}))),
      outline:{color:'#b9bfcc',width:1,style:'solid'},colWidths:[.5,.5],cellMinHeight:25,caption:'读数表'},
    {...box('plot','chart',50,220,430,275),chartType:'line',data:{labels:['第一次','第二次'],
      legends:['读数'],series:[[4,6]]},caption:'两次测量'},
    {...box('tiny','image',530,270,150,120),src:pixel,alt:'内联样本像素'},
    {...box('path','shape',720,290,180,80),path:'M 2 2 L 68 28',viewBox:[70,30],fill:'none',
      outline:{color:'#4f5bc9',width:2,style:'dashed'}},
    {...box('equation','latex',550,420,330,60),latex:'y = 2x'},
  ]}};
}
const quiz=()=>({type:'quiz',questions:[
  {id:'q1',question:'输入为三时，读数是多少？',type:'single',options:[{value:'a',label:'六'},{value:'b',label:'三'}],
    answer:['a'],analysis:'读数是输入的两倍。'},
  {id:'q2',question:'哪些读数可由整数输入得到？',type:'multiple',
    options:[{value:'a',label:'四'},{value:'b',label:'五'},{value:'c',label:'八'}],answer:['a','c']},
]});
const interactive=()=>({type:'interactive',widgetType:'simulation',widgetTitle:'读数实验',widgetHeight:240,
  html:'<!doctype html><html><body><label for="reading">输入</label><input id="reading" type="range" min="1" max="8" value="2">'+
    '<output id="readout"></output><script>const input=document.getElementById("reading");'+
    'const output=document.getElementById("readout");output.textContent="内联脚本就绪";'+
    'input.addEventListener("input",()=>{output.textContent=Number(input.value)*2;});</script></body></html>',
});
const pbl=()=>({type:'pbl',projectV2:{
  title:'验证倍增关系',description:'用同一个设置做两次试验，并记录条件。',language:'zh-CN',tags:[],
  uiPhase:'hero',status:'active',proficiency:'',submissions:[],evaluations:[],engagementEvents:[],threads:[],
  createdAt:new Date(0).toISOString(),updatedAt:new Date(0).toISOString(),
  scenario:{setting:'观测条件',goal:'怎样验证读数总是加倍？',characters:[]},
  roles:[{id:'instructor',type:'instructor',name:'观察员',description:'记录输入和读数'}],
  milestones:['设计试验','比较读数'].map((title,order)=>({id:'milestone-'+order,title,description:'条件与结果',order,
    status:order===0?'active':'locked',microtasks:[{id:'task-'+order,title:'核对两个输入',order:0,status:'todo',assignee:'user',hints:[]}]})),
},mentoryProject:{resources:[{name:'观察记录',url:'/readings/reference'}],deliverable:'带说明的观察报告'}});
const contents={slide,quiz,interactive,pbl};

export function classroomManifest({courseId,classroomId,title,agents,outlines,scenes,audio}) {
  const timestamp=0;
  return {formatVersion:4,courseId,classroomId,title,agents,outlines,audio,
    scenes:scenes.map((scene,order)=>({...scene,order,stageId:classroomId,createdAt:timestamp,updatedAt:timestamp})),
    stage:{id:classroomId,name:title,language:'zh-CN',agentIds:agents.map(agent=>agent.id),
      createdAt:timestamp,updatedAt:timestamp}};
}

export function nativeManifest(scope) {
  const outlines=kinds.map(type=>({id:'outline-'+type,type,title:'场景 '+type}));
  const agents=[{id:'tutor',name:'示例老师',role:'teacher'},{id:'peer',name:'示例同伴',role:'companion'},
    {id:'guest',name:'实验嘉宾',role:'guest'}];
  const scenes=outlines.map(({id,type,title},index)=>({id:'scene-'+type,outlineId:id,type,title,
    content:contents[type](),
    actions:[...(type==='slide'?[{id:'focus',type:'spotlight',elementId:'code'}]:[]),
      {id:'narrate',type:'speech',text:'讲解 '+type,audioId:'wav-'+type,
        agentId:['tutor','peer','guest','tutor'][index]}],
  }));
  const audio=Object.fromEntries(kinds.map(type=>['wav-'+type,{path:'audio/'+type+'.wav',mimeType:'audio/wav'}]));
  return classroomManifest({...scope,title:'合成场景课堂',agents,outlines,scenes,audio});
}

export function syntheticWave(sid=0) {
  const bytes=Buffer.alloc(44+8000*2*3);
  bytes.write('RIFF',0);
  bytes.writeUInt32LE(bytes.length-8,4);
  bytes.write('WAVEfmt ',8);
  bytes.writeUInt32LE(16,16);
  bytes.writeUInt16LE(1,20);
  bytes.writeUInt16LE(1,22);
  bytes.writeUInt32LE(8000,24);
  bytes.writeUInt32LE(16000,28);
  bytes.writeUInt16LE(2,32);
  bytes.writeUInt16LE(16,34);
  bytes.write('data',36);
  bytes.writeUInt32LE(bytes.length-44,40);
  for(let index=0;index<24000;index++)
    bytes.writeInt16LE(Math.sin(index*(.12+sid*.015))*1500,44+index*2);
  return bytes;
}

export async function nativeFixture(scope,edit) {
  const directory=await mkdtemp(path.join(await realpath(tmpdir()),'mentory-native-classroom-'));
  const cleanup=()=>rm(directory,{force:true,recursive:true});
  try {
    const manifest=nativeManifest(scope);
    edit?.(manifest);
    await mkdir(path.join(directory,'audio'));
    for(const [index,asset] of Object.values(manifest.audio).entries())
      await writeFile(path.join(directory,asset.path),syntheticWave(index));
    const artifactFile=path.join(directory,'classroom.json');
    await writeFile(artifactFile,JSON.stringify(manifest));
    return {artifactFile,directory,manifest,cleanup};
  } catch(error) {
    await cleanup();
    throw error;
  }
}


export function stageDraft(manifest) {
  const scenes=structuredClone(manifest.scenes);
  for(const scene of scenes)for(const action of scene.actions)
    if(action.type==='speech')action.audioId=scene.id+'/'+action.id;
  return {scenes};
}
