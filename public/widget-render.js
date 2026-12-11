export function renderWidget({typesetMathElement,installCodeCopy}) {
  window.__MINDALONG_RENDER_READY__=(async()=>{
    installCodeCopy();
    const render=()=>typesetMathElement(document.body,{inlineMarkdown:true});
    render();
    let scheduled;
    new MutationObserver(()=>{
      clearTimeout(scheduled);
      scheduled=setTimeout(render,60);
    }).observe(document.body,{childList:true,subtree:true,characterData:true});
    await document.fonts.ready;
  })();
}
