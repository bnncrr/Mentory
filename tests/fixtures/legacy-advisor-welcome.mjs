export const legacyWelcomeTexts = [
  '你好，我是你的伴知班主任。告诉我你正在学哪些课、近期目标和希望的讲解节奏，我们一起安排下一步。也可以先添加课程，把资料交给你的长期私教。',
  '你好，我是你的班主任。你可以从一件眼前的事说起：最近想学什么，有哪份作业快到期，或者把课程表、课件发给我。\n\n我会根据你告诉我的情况安排第一步，为需要持续学习的课建立私教，并把目标和资料交给他们。现在最想先做哪件事？',
];

export const legacyWelcome = (text = legacyWelcomeTexts[0]) => ({
  id:'advisor-welcome', role:'assistant', status:'complete', text, createdAt:'2026-11-20T00:00:00.000Z',
});
