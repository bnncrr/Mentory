'use strict';

(() => {
  const fontName='Noto Sans CJK SC, sans-serif';
  const ink='#182638';
  const plain=value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');

  function formula(element){
    const html=window.katex.renderToString(element.latex,{trust:false,throwOnError:false,maxExpand:300,maxSize:12});
    return {...element,html:'<span style="font-size:34px">'+html+'</span>'};
  }

  function captionedElement(element,siblings,rest,caption) {
    // A following text box can overlap the archived chart/table bounds. Leave
    // room for its caption while keeping that following box in place.
    const lowerText=siblings.filter(other=>other.type==='text' && other.top>element.top &&
      other.top<element.top+element.height && other.left<element.left+element.width &&
      element.left<other.left+other.width).map(other=>other.top-element.top);
    const usable=caption?Math.min(element.height,...lowerText):element.height;
    const captionHeight=caption?Math.min(32,usable/3):0;
    const contentHeight=usable-captionHeight;
    return [{...rest,height:contentHeight},...(caption?[{
      id:element.id+'--caption',type:'text',content:plain(caption),defaultFontName:fontName,defaultColor:ink,
      left:element.left,top:element.top+contentHeight,width:element.width,height:captionHeight,rotate:element.rotate,
    }]:[])];
  }
  window.mentoryHydrateSceneContent=content=>{
    if(content.type!=='slide')return content;
    const {canvas}=content;
    return {...content,canvas:{...canvas,elements:canvas.elements.flatMap(element=>{
      if(element.type==='latex')return [formula(element)];
      if(element.caption && ['chart','table'].includes(element.type)){
        const {caption,...rest}=element;
        return captionedElement(element,canvas.elements,rest,caption);
      }
      return [element];
    })}};
  };
})();
