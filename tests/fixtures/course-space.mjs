// Follow the same disclosure and exact-teacher navigation used by the course sidebar.
export async function openCourseTeacher(page, course, teacherId=course.teacherId) {
  const toggle=page.locator('[data-space="'+course.id+'"]');
  await toggle.waitFor();
  if(await toggle.getAttribute('aria-expanded')==='false')await toggle.click();
  await page.locator('[data-teacher="'+teacherId+'"]').click();
}
