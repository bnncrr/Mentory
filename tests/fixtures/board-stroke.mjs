// Exercise the real pen so the next message will include a frozen board.
export async function drawBoardStroke(page) {
  await page.locator('[data-tool=pen]').click();
  const box = await page.locator('#board-viewport').boundingBox();
  await page.mouse.move(box.x+50,box.y+50);
  await page.mouse.down();
  await page.mouse.move(box.x+110,box.y+75,{steps:8});
  await page.mouse.up();
  await page.locator('#composer-hint[data-board-attached]').waitFor({state:'attached'});
  await page.waitForFunction(()=>document.querySelector('#board-saved').textContent==='已保存');
}
