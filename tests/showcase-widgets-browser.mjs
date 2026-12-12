import { openCourseTeacher } from './fixtures/course-space.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import {createRequire} from 'node:module';
import {createApp} from '../server/app.mjs';
import {teachingTools} from '../server/teaching-tools.mjs';
import {SnapshotService} from '../server/snapshots.mjs';
import {showcaseWidgets} from './fixtures/showcase/widgets.mjs';

const root=process.cwd(), dir=path.join(root,'test-results/showcase/visuals');
await fs.mkdir(dir,{recursive:true});
const dataDir=await fs.mkdtemp(path.join(dir,'data-'));
process.env.PLAYWRIGHT_BROWSERS_PATH=path.join(root,'.tools/browsers');
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const app=await createApp({mock:true,dataDir,port:0});
let browser,preview;
const read=frame=>frame.locator('body').evaluate(()=>MindAlong.getState().readouts);
const set=async(frame,id,value)=>{
  await frame.locator('#'+id).fill(String(value));
  await frame.locator('#'+id).dispatchEvent('input');
};
const near=(a,b,e=.00002)=>assert.ok(Math.abs(a-b)<e,`${a} 与独立计算 ${b} 不一致`);
function orbit(a,t) {
  // Integrate the two Cartesian equations independently from the card's polar solution.
  let x=1,y=0;
  const steps=1400,h=t/steps;
  const d=(x,y)=>[a*x-y,x+a*y];
  for(let i=0;i<steps;i++) {
    const [u,v]=d(x,y),[u2,v2]=d(x+h*u/2,y+h*v/2),[u3,v3]=d(x+h*u2/2,y+h*v2/2),[u4,v4]=d(x+h*u3,y+h*v3);
    x+=h*(u+2*u2+2*u3+u4)/6;y+=h*(v+2*v2+2*v3+v4)/6;
  }
  return [x,y];
}
function combinations(n) {
  // Enumerate the actual tokens; avoid relying on the widget's binomial formula.
  const picked=[];
  for(let mask=0;mask<128;mask++){
    const row=[0,0,0];for(let i=0;i<7;i++)if(mask&(1<<i))row[i<3?0:i<5?1:2]++;
    if(row.reduce((a,b)=>a+b,0)===n)picked.push(row);
  }
  return picked;
}
const asNumber=value=>{const [a,b='1']=value.split('/');return Number(a)/Number(b);};
const check={
  async ode(frame){
    for(const [a,turns] of [[-.2,0],[-.16,1],[0,1],[.16,.5],[.2,1]]){
      await set(frame,'alpha',a);await set(frame,'turns',turns);
      const out=await read(frame),[x,y]=orbit(a,2*Math.PI*turns);
      near(out.radius,Math.hypot(x,y));
      const p=await frame.locator('#phase circle[fill="#ffcf6e"]').evaluate(el=>[el.cx.baseVal.value,el.cy.baseVal.value]);
      const origin=await frame.locator('#phase circle[fill="#e4fbef"]').evaluate(el=>[el.cx.baseVal.value,el.cy.baseVal.value]);
      const scale=await frame.locator('#phase circle[stroke="#91a7ae"]').evaluate(el=>el.r.baseVal.value);
      near((p[0]-origin[0])/scale,x);near((origin[1]-p[1])/scale,y);
    }
    await frame.getByRole('button',{name:'内旋'}).click();await set(frame,'turns',1);
  },
  async micro(frame){
    for(const [price,labor] of [[.5,8],[1,4],[2.4,7.1],[4,2]]){
      await set(frame,'wage',price);await set(frame,'labor',labor);
      const r=await read(frame),lowest=Math.min(...Array.from({length:4001},(_,i)=>{const candidate=2+6*i/4000;return price*candidate+16/candidate;}));
      near(r.minimumCost,lowest);near(Math.sqrt(r.capital*labor),4);
      near(r.cost,price*labor+16/labor);near(r.saving,r.cost-lowest);
      near(r.optimumCapital/r.optimumLabor,price);
    }
    await set(frame,'wage',2);await set(frame,'labor',6);
  },
  async accounting(frame){
    for(const [amount,percentage] of [[4000,0],[12000,50],[16000,100]]){
      await set(frame,'sale',amount);await set(frame,'pct',percentage);
      let cash=10000,ar=0,revenue=0,expense=0;
      for(let s=0;s<4;s++){
        if(s===1){ar+=amount;revenue+=amount;}
        if(s===2){ar-=amount*percentage/100;cash+=amount*percentage/100;}
        if(s===3){cash-=3000;expense+=3000;}
        await frame.locator('[data-step="'+s+'"]').click();
        const r=await read(frame);
        assert.equal(r.cash,cash);assert.equal(r.receivables,ar);assert.equal(r.profit,revenue-expense);
        assert.equal(r.cash+r.receivables,r.equity);assert.equal(r.operatingCashFlow,cash-10000);
      }
    }
    await set(frame,'sale',12000);await set(frame,'pct',50);
  },
  async probability(frame){
    for(const n of [1,2,3,4,5]){
      await set(frame,'sample',n);const pool=combinations(n);
      for(let x=0;x<=3;x++)for(let y=0;y<=2;y++){
        const cell=frame.locator('[data-cell="'+x+','+y+'"]'), ways=pool.filter(r=>r[0]===x&&r[1]===y).length;
        assert.equal(await cell.isDisabled(),ways===0);
        near(asNumber(await cell.innerText()),ways/pool.length);
        if(!ways)continue;await cell.click();
        const r=await read(frame);
        near(asNumber(r.conditional),ways/pool.filter(row=>row[1]===y).length);
      }
    }
    await set(frame,'sample',2);await frame.locator('[data-cell="1,1"]').click();
  }
};
try{
  const base=await app.listen();browser=await chromium.launch();
  preview=new SnapshotService({root,dataDir,baseUrl:base});
  const specs=await showcaseWidgets(), report={};
  for(const [key,spec] of Object.entries(specs)){
    const {teacher,course}=await app.store.createCourse({name:spec.title});
    const tools=teachingTools({store:app.store,teacher,course,run:{id:'trial-'+key},verifyWidget:preview.verifyWidget.bind(preview)});
    const receipt=await tools.find(t=>t.name==='board_widget').execute(spec);
    assert.equal(receipt.preview.rendered,true);
    const trial=receipt.preview.trial;
    assert.ok(trial && (trial.graphicChanged || Object.keys(trial.changedReadouts).length));
    const page=await browser.newPage({viewport:{width:1440,height:950}});
    const errors=[];page.on('pageerror',e=>errors.push(e.message));
    await page.goto(base);await openCourseTeacher(page,course);await page.locator('#board-expand').click();
    const widget=page.locator('[data-block-id="'+spec.blockId+'"]'), frame=widget.frameLocator('iframe');
    await frame.locator('main').waitFor();
    await check[key](frame);
    const observed=await read(frame);
    await page.waitForFunction(()=>document.querySelector('#board-saved').textContent==='已保存');
    await widget.screenshot({path:path.join(dir,key+'-board.png')});
    await page.reload();await frame.locator('main').waitFor();
    await page.waitForFunction(()=>document.querySelector('.widget-loading[hidden]'));
    assert.deepEqual(await read(frame),observed);
    const mobile=[];
    // Inspect the actual expanded classroom card instead of overriding iframe dimensions.
    for(const width of [320,390]){
      await page.setViewportSize({width,height:850});await page.locator('[data-reader-close]').click();
      const expand=page.locator('#board-widget-open');
      await expand.click();
      await widget.getByRole('button',{name:'回到黑板'}).waitFor();
      assert.ok(await widget.evaluate(el=>el.matches(':popover-open')));
      const geometry=await frame.locator('body').evaluate(el=>({body:el.scrollWidth,width:el.clientWidth}));
      assert.ok(geometry.width>=width-35 && geometry.width<=width,key+' '+JSON.stringify(geometry));
      assert.ok(geometry.body<=geometry.width+1);
      assert.deepEqual(await read(frame),observed);
      if(width===390)await page.screenshot({path:path.join(dir,key+'-mobile.png')});
      if(key==='ode')await set(frame,'alpha',.08);
      await widget.getByRole('button',{name:'回到黑板'}).click();
      await expand.waitFor();
      assert.ok(await widget.evaluate(el=>!el.matches(':popover-open')));
      if(key==='ode'){
        near((await read(frame)).alpha,.08);
        await set(frame,'alpha',observed.alpha);
      }
      mobile.push({width,...geometry});
      await page.locator('#mobile-chat').click();
    }
    assert.deepEqual(errors,[]);await page.close();report[key]={blockId:spec.blockId,readouts:observed,trial,mobile};
  }
  await fs.writeFile(path.join(dir,'verified.json'),JSON.stringify(report,null,2));
  console.log('四科教具通过真实板书工具试画、独立数值核对、状态恢复与 320/390px 排版。',dir);
}finally{await browser?.close();await preview?.close();await app.close();}
