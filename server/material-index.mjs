// An index points to stable course files. Its sections never change their storage paths.
import {directoryEntries, directoryFolders} from '../public/material-index.js';
const collate = new Intl.Collator('zh-CN',{numeric:true});

export function materialIndex(course) {
  const groups = new Map(), sections = Object.create(null);
  const entries = directoryEntries(course).sort((a,b)=>collate.compare(a.name,b.name));
  for (const file of course.materials || []) {
    if (typeof file.indexSection === 'string') sections[file.id] = file.indexSection;
  }
  for (const {folder,id} of entries) {
    if (!groups.has(folder)) groups.set(folder,[]);
    groups.get(folder).push(id);
  }
  const shelves=[...groups].sort(([a],[b])=>collate.compare(a,b)).map(([name,files])=>({name,files}));
  const directories=[...directoryFolders(course,entries).keys()].filter(Boolean).sort(collate.compare);
  return {sections,shelves,directories};
}

export function materialIndexMarkdown(course,markdownPath) {
  const files=new Map(course.materials.map(f=>[f.id,f])), {shelves,directories}=materialIndex(course);
  const parts=['# '+course.name+'：资料索引', '本索引收录资料 '+files.size+' 份。'];
  if (directories.length) parts.push('## 课程目录\n\n'+directories.map(name=>'- '+name).join('\n'));
  for (const shelf of shelves) {
    if (shelf.name) parts.push('## '+shelf.name);
    for (const id of shelf.files) {
      const f=files.get(id);
      const lines=[(shelf.name?'### ':'## ')+f.name.replace(/[\r\n]/g,' '),'',
        '- 原件：[打开文件]('+markdownPath(f.relativePath)+')',
        f.textPath ? '- 提取文本：[按页检索]('+markdownPath(f.textRelativePath)+')' : '- 提取状态：'+(f.extractionStatus || '仅原文件'),
        '- 来源：'+(f.source==='upload'?'学生上传':f.source==='scan'?'课程目录新增':f.sourcePath || '本机导入')];
      if (f.locations?.length) lines.push('- 原目录位置：'+f.locations.map(l=>l.relative).join('、'));
      lines.push('- SHA-256：'+f.sha256,'- 页数：'+(f.pages ?? '未知')+'；归档：'+f.createdAt);
      if (f.description) lines.push('- 用途：'+f.description);
      parts.push(lines.join('\n'));
    }
  }
  if (!files.size) parts.push('尚未导入资料。');
  if (course.materialHistory?.length) {
    parts.push('## 来源目录中的旧版本\n\n'+course.materialHistory.map(file=>
      '- ['+file.name.replace(/[\r\n]/g,' ')+']('+markdownPath(file.relativePath)+') · '+file.sha256.slice(0,12)).join('\n'));
  }
  return parts.join('\n\n')+'\n';
}
