// Runs only inside the local teaching-card frame. JSXGraph owns geometry and input.
(() => {
  function mount(options,setup) {
    const host=document.querySelector('#graph');
    const error=document.querySelector('#graph-error');
    const controls=document.querySelector('#readouts');
    const reset=document.querySelector('#graph-reset');
    const saved=window.Mentory.getState()||{};
    const tracked=new Map(),observations=new Map(),series=new Map();
    const palette=['#4c5baa','#27796d','#b45e2e','#865090','#457d9f'];
    let scheduled=0,previous='';
    try {
      // JSXGraph's standard functiongraph builds its identity coordinate in JessieCode.
      // Its AST interpreter works inside the board's CSP without dynamic compilation.
      JXG.Options.jc.compile=false;
      const board=JXG.JSXGraph.initBoard(host.id,{
        boundingbox:options.boundingBox,axis:options.axes,keepaspectratio:options.equalUnits!==false,renderer:'svg',
        showCopyright:false,showNavigation:false,showInfobox:false,
        pan:{enabled:false},zoom:{wheel:false,enabled:false},keyboard:{enabled:true},defaultAxes:{x:{strokeColor:'#8393a9',highlight:false,ticks:{strokeColor:'#c7d1df',label:{fontSize:15,strokeColor:'#596980'}}},y:{strokeColor:'#8393a9',highlight:false,ticks:{strokeColor:'#c7d1df',label:{fontSize:15,strokeColor:'#596980',...(host.clientWidth<370?{anchorX:'left',offset:[4,1]}:{})}}}},
      });
      function track(id,read,restore,valid) {
        if(typeof id!=='string'||!id.trim()||tracked.has(id))throw Error('交互对象需使用不重复的稳定键。');
        const initial=read(), stored=saved.elements?.[id];
        if(valid(stored))restore(stored);
        tracked.set(id,{read,initial,restore,valid});
      }
      function remember(id,element) {
        const slider=element?.elType==='slider';
        if(!slider && !(element?.elType==='point'||element?.elType==='glider'))throw Error('remember 支持可拖动的点和滑块。');
        if(slider)track(id,()=>element.Value(),value=>element.setValue(value),Number.isFinite);
        else track(id,()=>[element.X(),element.Y()],value=>element.moveTo(value,0),value=>Array.isArray(value)&&value.length===2&&value.every(Number.isFinite));
        return element;
      }
      function parameter(id,label,{min,max,value,step=1}={}) {
        if(!label || typeof label!=='string' || ![min,max,value,step].every(Number.isFinite) || min>=max || value<min || value>max || step<=0)throw Error('parameter 需要名称与有效的 min、max、value、step。');
        const wrap=document.createElement('label'),input=document.createElement('input'),out=document.createElement('output');
        wrap.className='graph-parameter';wrap.append(document.createTextNode(label),out,input);
        input.type='range';input.id='graph-param-'+id;input.setAttribute('aria-label',label);
        input.min=min;input.max=max;input.step=step;input.value=value;out.htmlFor=input.id;
        const read=()=>input.valueAsNumber;
        const display=()=>{
          out.value=input.value;
          input.style.setProperty('--range-fill',100*(read()-min)/(max-min)+'%');
        };
        const restore=n=>{input.value=n;display();};
        track(id,read,restore,Number.isFinite);display();
        input.addEventListener('input',()=>{display();board.update();publish();});
        document.querySelector('#graph-parameters').append(wrap);
        return read;
      }
      function curve(label,fn,range,options={}) {
        const i=series.size;
        if(typeof label!=='string' || !label.trim() || series.has(label) || typeof fn!=='function' ||
          !Array.isArray(range) || range.length!==2 || !range.every(Number.isFinite) || range[0]>=range[1])throw Error('curve 需要唯一图例名、函数和递增的有限区间。');
        const color=/^#[0-9a-f]{6}$/i.test(options.color||'')?options.color:palette[i%palette.length];
        const dash=[0,2,1][i%3],lineStyle=['solid','dashed','dotted'][i%3];
        const swatch=document.createElement('span');swatch.className='series';swatch.textContent=label;
        swatch.style.setProperty('--series',color);swatch.style.setProperty('--line-style',lineStyle);
        document.querySelector('#graph-legend').append(swatch);series.set(label,color);
        return board.create('functiongraph',[fn,...range],{name:label,strokeColor:color,strokeWidth:3.4,dash,highlight:false,fixed:true});
      }
      function readout(label,value,options={}) {
        if(typeof label!=='string'||!label.trim()||label.length>100||typeof value!=='function'||observations.has(label))throw Error('观测值需要唯一名称和取值函数。');
        const line=document.createElement('div'),dt=document.createElement('dt'),dd=document.createElement('dd');
        if(options.note===true)line.classList.add('observation-note');
        if(series.has(options.series))line.style.setProperty('--series',series.get(options.series));
        dt.textContent=label;line.append(dt,dd);controls.append(line);observations.set(label,{value,dd});
      }
      function publish() {
        cancelAnimationFrame(scheduled);scheduled=0;
        const elements=Object.create(null),readouts=Object.create(null);
        let moved=false;
        for(const [id,item] of tracked){
          const value=item.read();if(!item.valid(value))continue;
          elements[id]=value;moved ||= JSON.stringify(value)!==JSON.stringify(item.initial);
        }
        for(const [label,item] of observations){
          const raw=item.value();
          const value=(typeof raw==='number' && Number.isFinite(raw))?Number(raw.toPrecision(9)):String(raw??'');
          readouts[label]=value;if(item.dd.textContent!==String(value))item.dd.textContent=String(value);
        }
        reset.hidden=!tracked.size;reset.disabled=!moved;
        const state={elements,readouts},encoded=JSON.stringify(state);
        if(encoded!==previous){previous=encoded;window.Mentory.setState(state);}
      }
      window.MentoryGraph.controls=()=>Object.fromEntries(Array.from(tracked,([id,item])=>[id,item.read()]));
      const baseline=board.objectsList.length;
      setup({board,JXG,remember,readout,parameter,curve});
      if(board.objectsList.length===baseline)throw Error('请添加本题要观察的图形对象。');
      board.update();publish();
      const refresh=()=>{if(!scheduled)scheduled=requestAnimationFrame(publish);};
      board.on('update',refresh);
      reset.onclick=()=>{for(const item of tracked.values())item.restore(item.initial);board.update();publish();};
      window.addEventListener('mindalong:before-capture',publish);
      host.dataset.ready='true';
    }catch(cause){
      error.textContent='教具构图未完成。'+String(cause?.message||cause).slice(0,250);
      host.dataset.ready='false';
    }
  }
  window.MentoryGraph=window.MindAlongGraph={mount};
})();
