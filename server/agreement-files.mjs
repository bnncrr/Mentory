import { promises as fs, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

export const agreementMarker = '<!-- MENTORY:AGREEMENT:v2 -->';
export const MANAGED_START = '<!-- MENTORY:MANAGED:START -->';
export const MANAGED_END = '<!-- MENTORY:MANAGED:END -->';
export const managedIntroduction = '在自动维护区外追加人工约定；Mentory 只更新自动维护区，保留区外内容。';
const managedBoundary = /^<!-- (MENTORY):MANAGED:(START|END) -->[ \t]*\r?$/;
export const agreementHeadings = {
  global: ['我是谁', '我长期想达成什么', '我希望老师怎样教我', '我怎样学得最好', '我的时间与限制', '其他要长期记住的事', '待确认'],
  course: ['这门课的目标', '我的起点', '资料与使用', '默认怎么教', '提问、提示与示范', '板书与笔记', '练习、作业与复习', '老师分工', '学生原话', '待确认'],
};

export const agreementTeachingHeading = scope => scope === 'global' ? '我希望老师怎样教我' : '默认怎么教';

export function agreementSkeleton(scope, name, body = '', manual = '') {
  const title = scope === 'global' ? '全局学习约定' : String(name).replace(/[\r\n]/g, ' ') + '：课程约定';
  const teaching = agreementTeachingHeading(scope);
  const sections=agreementHeadings[scope].map(heading=>'## ' + heading + (heading === teaching && body ? '\n\n' + body : ''));
  return [agreementMarker, '# ' + title,
    ...(scope==='global'?[managedIntroduction,MANAGED_START,...sections,MANAGED_END]:sections),
    ...(manual ? ['## 人工补充\n\n' + manual] : [])].join('\n\n') + '\n';
}

export function readAgreement(filename) {
  try {
    const bytes = readFileSync(filename);
    return {bytes, markdown: bytes.toString('utf8'), hash: createHash('sha256').update(bytes).digest('hex')};
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

// Ignore heading-shaped examples inside fenced Markdown code blocks.
function* unfencedLines(markdown) {
  let fence;
  for(const token of markdown.matchAll(/[^\n]+|^$/gm)){
    const line=token[0].replace(/\r$/,'');
    const run = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (run && run[1][0] === fence[0] && run[1].length >= fence.length && !run[2].trim()) fence = undefined;
    } else if (run) {
      fence = run[1];
    } else {
      yield {line,index:token.index};
    }
  }
}

export function managedRegion(markdown) {
  let start;
  for(const {line,index} of unfencedLines(markdown)){
    const boundary=managedBoundary.exec(line);
    if(boundary?.[2]==='START')start={index,after:index+line.length};
    if(boundary?.[2]==='END' && start)return {start,end:{index,after:index+line.length}};
  }
  return null;
}

export function agreementContent(markdown) {
  return markdown?.replace(/^<!-- MENTORY:AGREEMENT:v2 -->\r?\n?/, '').split(/\r?\n/).some(line =>
    line.trim() && line.trim()!==managedIntroduction && !/^\s*#{1,6}\s/.test(line) && !/^\s*<!--.*-->\s*$/.test(line)) ? markdown : '';
}

function agreementLines(markdown) {
  return Array.from(unfencedLines(markdown.replace(/<!--[\s\S]*?-->/g, '')),({line})=>line.trimEnd());
}

export function missingAgreementHeading(scope, markdown) {
  const lines = agreementLines(markdown);
  return agreementHeadings[scope].find(heading=>!lines.includes('## ' + heading));
}

export function validateAgreement(scope, markdown) {
  const invalid = message => Object.assign(new Error(message), {status:400, code:'INVALID_AGREEMENT'});
  if (typeof markdown !== 'string' || markdown.includes('\0') || Buffer.byteLength(markdown) > 24_000)
    throw invalid('学习约定须为 24000 字节以内的文字。');
  const lines = agreementLines(markdown);
  const missing = agreementHeadings[scope].find(heading=>!lines.includes('## ' + heading));
  if (missing) throw invalid('学习约定缺少标题：' + missing);
  if (!lines.some(line => {
    const value = line.trim().replace(/^[-*+]\s+/, '').trim();
    return value && value!==managedIntroduction && !/^#{1,6}\s/.test(value) && !/^(?:[-_*]+|待填写|待补充|TODO|TBD|（待填写）|\(待填写\))$/i.test(value);
  })) throw invalid('请填写实际约定。');
}

export async function stageAgreement(filename, content) {
  const temp = filename + '.' + randomUUID() + '.tmp';
  const file = await fs.open(temp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(content);
      await file.sync();
    } finally { await file.close(); }
    return temp;
  } catch (error) {
    await fs.unlink(temp).catch(() => {});
    throw error;
  }
}

export async function ensureAgreement(filename, markdown) {
  if (readAgreement(filename)) return false;
  await fs.mkdir(path.dirname(filename), {recursive:true});
  const temp = await stageAgreement(filename, markdown);
  try {
    await fs.link(temp, filename);
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return false;
  } finally { await fs.unlink(temp); }
}
