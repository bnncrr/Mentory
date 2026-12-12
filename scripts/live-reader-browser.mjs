import assert from 'node:assert/strict';

export async function waitForPdfPage(page, {courseId, materialId, physicalPage}) {
  await page.waitForFunction(({courseId, materialId, physicalPage}) => {
    const image=document.querySelector('#tutor-reader [data-reader-sheet] .reader-pdf img');
    if(!image?.complete || !image.naturalWidth || image.alt!=='PDF 物理第 '+physicalPage+' 页')return false;
    const url=new URL(image.currentSrc);
    return url.pathname==='/api/materials/page-image' && url.searchParams.get('courseId')===courseId &&
      url.searchParams.get('id')===materialId && url.searchParams.get('page')===String(physicalPage);
  },{courseId,materialId,physicalPage});
}

export async function openMaterialPage(page, {courseId, materialId, physicalPage}) {
  const responseForPage=wanted=>page.waitForResponse(response=>{
    const url=new URL(response.url());
    return response.request().method()==='GET' && url.pathname==='/api/materials/page' &&
      url.searchParams.get('courseId')===courseId && url.searchParams.get('id')===materialId &&
      (wanted===undefined || url.searchParams.get('page')===String(wanted));
  });
  const existing=page.locator('[data-reader-tab="'+materialId+'"]');
  // Opening the reading pane can resume the last file directly. Register the
  // response listener before that click, including when its tab is hidden.
  const opening=responseForPage();
  const wasVisible=await existing.isVisible();
  if(!wasVisible)await page.locator('#open-reader').click();
  if(await existing.isVisible()){
    if(wasVisible||await existing.getAttribute('aria-selected')!=='true')await existing.click();
  }else{
    const directory=page.locator('[data-reader-directory]');
    if(await directory.isVisible())await directory.click();
    await page.locator('[data-reader-open="'+materialId+'"]').first().click();
  }
  assert.ok((await opening).ok(),'资料页未能打开。');
  const input=page.locator('#tutor-reader [data-reader-page]');
  if(Number(await input.inputValue())!==physicalPage){
    const moving=responseForPage(physicalPage);
    await input.fill(String(physicalPage));
    await input.dispatchEvent('change');
    assert.ok((await moving).ok(),'指定的物理页未能打开。');
  }
  await waitForPdfPage(page,{courseId,materialId,physicalPage});
}
