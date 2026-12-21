import {recordToolReceipt} from '../public/agent-activity.js';
import {managementError,managementName,removalSelection,removeCourseRecords,rosterChange} from './course-management.mjs';
import {formatTopicPreview} from '../public/text-utils.js';
import {assertVideoWorkspace} from './video-workspace.mjs';
import {interruptVideoClassrooms,settleVideoProposal,videoClassroomMethods} from './video-classrooms.mjs';
import { materialIndexMarkdown } from './material-index.mjs';
import { activityByDay, planResource, revisePlan, reviseTask } from './planning.mjs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { agreementContent, agreementMarker, agreementSkeleton, ensureAgreement,
  managedIntroduction, managedRegion, MANAGED_START, MANAGED_END, missingAgreementHeading, readAgreement,
  stageAgreement, validateAgreement } from './agreement-files.mjs';
import { agreementSections, handoffText, latestLearningReference, syncWelcome } from './agreements.mjs';
import {learningOrigin, recoverableLesson, courseProgress, courseRecords, learningRevision, learningSourcesMarkdown, positionEntry, recentClassroomExchanges } from './learning.mjs';
import {exerciseSources, publicLearningRecord, freezeExercise, learningRecordsForTeacher, pendingLearningRecord, publishExerciseBoard, linkExerciseReply, publishedLearningRecord} from './learning.mjs';
import { changeMaterial } from './course-library.mjs';
import { advisorDirectory, applyDirectoryAction, assertDirectoryPlacement, directoryState } from './library-directory.mjs';
import { normalizeDirectory } from '../public/material-index.js';
import { isMaterialImage, materialExtraction, maxMaterialBytes } from './material-types.mjs';
import {resolveBoardReferences,submissionIndex} from './board-history.mjs';
import { roleTemplates, fillTemplate } from './templates/index.mjs';
import { ensureMemoryMainFiles } from './advisor-memory.mjs';
import { BOOTSTRAP_MARKER, dataBearingWorkspace, missingStateError } from './workspace-state.mjs';
import { scheduledOrigin, scheduledPending } from './scheduled-turns.mjs';
import { defaultAgentAccess } from './agent-access.mjs';
import {studentRunError, studentRunView} from './error-copy.mjs';
import {visibleAssistantText} from './runtime/tool-notation.mjs';

const copy = value => value == null ? value : structuredClone(value);
const now = () => new Date().toISOString();
function studentBoardContent(board) {
  return board.pages.flatMap(page => {
    const blocks = (page.blocks ?? []).filter(block => block.placedBy === 'student');
    const ink = page.ink ?? [];
    const notes = page.notes ?? [];
    return blocks.length || ink.length || notes.length ? [{id:page.id,blocks,ink,notes}] : [];
  });
}
function assertStudentBoardPreserved(live, proposed) {
  if (!isDeepStrictEqual(studentBoardContent(live),studentBoardContent(proposed)))
    throw Object.assign(new Error('学生的原作、笔迹和便签由学生管理。请保留原内容，在新的板书块中给出反馈。'),
      {status:409,code:'BOARD_STUDENT_WORK_PROTECTED'});
}
const annotated = page => [...(page.ink??[]),...(page.notes??[])].some(mark=>mark.author!=='teacher');
function protectAnnotatedPages(previous,next,teacherWrite){
  const pages=new Map(next.pages.map(page=>[page.id,page]));
  for(const page of previous.pages){
    if(!page.teacherAppendOnly && !annotated(page))continue;
    const proposed=pages.get(page.id);
    if(teacherWrite){
      const {blocks,teacherAppendOnly,...paper}=page;
      const {blocks:replacement,teacherAppendOnly:flag,...candidate}=proposed??{};
      if(!replacement || !isDeepStrictEqual(candidate,paper) ||
          !isDeepStrictEqual(replacement.slice(0,blocks.length),blocks) ||
          new Set(replacement.map(block=>block.id)).size!==replacement.length)
        throw Object.assign(Error('这页已保留学生的圈画或批注。请保留已有内容，在页末添加一个新板书块。'),
          {status:409,code:'BOARD_PAGE_APPEND_ONLY'});
    }
    if(proposed)proposed.teacherAppendOnly=true;
  }
  for(const page of next.pages)if(annotated(page))page.teacherAppendOnly=true;
}
function addBoardRefs(destination,references) {
  for(const ref of references)
    if(!destination.some(saved=>saved.pageId===ref.pageId && saved.blockId===ref.blockId))destination.push(ref);
}
const slug = name => String(name).normalize('NFKC').replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'course';
const activeStatus = new Set(['queued', 'pending', 'running', 'capturing', 'generating']);
const uploadId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const uploadDigest = /^[a-f0-9]{64}$/;
const uploadError = (message,status,code) => Object.assign(new Error(message),{status,code});
const markdownPath = relative => relative.split('/').map(part => encodeURIComponent(part).replaceAll('(', '%28').replaceAll(')', '%29')).join('/');
const safeConfig = new Set(['model', 'baseUrl', 'credentialFile', 'modelConnections', 'activeConnectionId', 'configured', 'mode', 'contextLimit', 'maxOutputTokens', 'port', 'host', 'agentAccess', 'classroomDestination', 'pendingConnectionConsent', 'pendingConnectionReason']);
const defaultTutorName = '课程老师';
const tutorMarks = ['◉', '◇', '△', '✦', '▧', '◒', '⬡', '✳'];
const courseMembers = (draft, courseId) => draft.teachers.filter(teacher => teacher.courseId === courseId);

function isPathSegment(id) {
  return typeof id === 'string' && id.length > 0 && id !== '.' && id !== '..' &&
    !/[/\\:\0]/.test(id) && Buffer.byteLength(id) <= 255;
}

function teacherSegment(id) {
  if (isPathSegment(id) && /^[\p{L}\p{N}._-]{1,127}$/u.test(id)) return id;
  return 'id-' + createHash('sha256').update(id).digest('hex').slice(0, 32);
}

function teacherInstructionDir(teacher) {
  return teacher.courseId ? path.join(teacher.workDir, 'teachers', teacherSegment(teacher.id)) : teacher.workDir;
}

function tutorName(value, fallback = '') {
  if (value === undefined || typeof value === 'string' && !value.trim()) value = fallback;
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 60 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw Object.assign(new Error('老师称呼应为 1 至 60 字的单行文字。'), {status:400});
  }
  return value.trim();
}

function tutorGuidance(value = '') {
  if (typeof value !== 'string' || value.length > 2400 || value.includes('\0')) {
    throw Object.assign(new Error('老师的授课指引应为 2400 字以内的文字。'), {status:400});
  }
  return value.trim();
}

function lastTopic(messages = []) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'user' || message.source?.kind === 'delegation') continue;
    const text = message.text?.trim() || message.references?.[0]?.name || message.attachments?.[0]?.name;
    if (typeof text === 'string' && text) return [...formatTopicPreview(text)].slice(0, 68).join('');
  }
  return '';
}

function assistantProcessing(run,includeSteps) {
  if(!run)return {};
  const started=Date.parse(run.startedAt), finished=Date.parse(run.finishedAt);
  const calls=new Map();
  if(includeSteps)for(const event of run.evidence || [])if(event.type==='tool')recordToolReceipt(calls,event);
  const toolReceipts=[...calls.values()].map(receipt=>receipt.status==='started'?{...receipt,status:'unknown'}:receipt);
  return {
    ...(Number.isFinite(started)&&Number.isFinite(finished)&&finished>=started?{processingMs:finished-started}:{}),
    ...(toolReceipts.length?{toolReceipts}:{}),
  };
}

const courseAccents = ['amber','jade','violet','rose','sky','olive','clay','turquoise','orchid','indigo'];
const nearbyHues = [['amber','clay'],['jade','turquoise'],['violet','orchid'],['sky','indigo'],['olive','jade'],['rose','orchid']];
function assignCourseAccents(courses) {
  const usage = new Map(courseAccents.map(accent => [accent, 0]));
  for (const {accent} of courses) {
    if (usage.has(accent)) usage.set(accent, usage.get(accent) + 1);
  }
  for (const [index, course] of courses.entries()) {
    if (usage.has(course.accent)) continue;
    const leastUsed = Math.min(...usage.values());
    let choices = courseAccents.filter(accent => usage.get(accent) === leastUsed);
    const recent = courses.slice(Math.max(0,index-2), index).map(c => c.accent);
    // At a palette boundary reuse distant hues before those in the preceding rows.
    const costs = choices.map(accent => recent.reduce((sum, previous, i) => {
      const cost = accent === previous ? 4 : Number(nearbyHues.some(pair => pair.includes(accent) && pair.includes(previous)));
      return sum + (i + 1) * cost;
    },0));
    const lowest = Math.min(...costs);
    choices = choices.filter((_,i) => costs[i] === lowest);
    const seed = createHash('sha256').update(course.id).digest().readUInt32BE();
    course.accent = choices[seed % choices.length];
    usage.set(course.accent,usage.get(course.accent)+1);
  }
}

async function writeManagedMarkdown(filename, content, title) {
  const original = await fs.readFile(filename, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
  const header = content.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/)?.[0] || '';
  const previous = original;
  if (header) content = content.slice(header.length);
  // Literal marker examples in a student's Markdown must never become file boundaries.
  content = content.replace(/<!-- MENTORY:MANAGED:(START|END) -->/g,
    (_, boundary)=>'&lt;!-- MENTORY:MANAGED:'+boundary+' --&gt;');
  const managed = `${MANAGED_START}\n${content.trim()}\n${MANAGED_END}`;
  const region=managedRegion(previous);
  let next;
  if (region) next = previous.slice(0, region.start.index) + managed + previous.slice(region.end.after);
  else if (previous.trim()) next = `${previous.trimEnd()}\n\n${managed}\n`;
  else next = `# ${title}\n\n${managedIntroduction}\n\n${managed}\n\n## 人工补充约定\n\n`;
  if (header && !next.startsWith('---\n') && !next.startsWith('---\r\n')) next = header + '\n' + next;
  if (next !== original) await atomicWrite(filename, next);
  return next !== original;
}

const manualMarker = '<!-- MENTORY:MANUAL:START -->';
async function writeProjection(filename, content, {preserveManual = false} = {}) {
  const previous = await fs.readFile(filename, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; });
  let manual = '';
  if (preserveManual && previous) {
    const index = previous.indexOf(manualMarker);
    if (index >= 0) manual = previous.slice(index + manualMarker.length).replace(/^\r?\n/, '');
  }
  const next = preserveManual ? content.replace(/\s+$/, '') + '\n\n' + manualMarker + '\n' + manual : content;
  if (previous === next) return false;
  await atomicWrite(filename, next);
  return true;
}

const catalogStart = '<!-- MENTORY:CATALOG:START -->';
const catalogEnd = '<!-- MENTORY:CATALOG:END -->';

async function writeCourseIndex(course) {
  const filename = path.join(course.workDir, 'INDEX.md');
  const catalog = materialIndexMarkdown(course,markdownPath).trimEnd();
  const region = catalogStart + '\n' + catalog + '\n' + catalogEnd;
  const read = async () => {
    try {
      const type=await fs.lstat(filename);
      if (!type.isFile()) throw Object.assign(Error('课程资料索引必须是普通文件。'),{code:type.isDirectory()?'EISDIR':'EINVAL'});
      return await fs.readFile(filename,'utf8');
    } catch (error) { if (error.code !== 'ENOENT') throw error; return ''; }
  };
  let changed = false;
  while (true) {
    const previous = await read();
    const starts = [...previous.matchAll(/^<!-- MENTORY:CATALOG:START -->\r?$/gm)];
    const ends = [...previous.matchAll(/^<!-- MENTORY:CATALOG:END -->\r?$/gm)];
    let next;
    if (starts.length === 1 && ends.length === 1 && starts[0].index < ends[0].index) {
      const before = previous.slice(0,starts[0].index);
      const after = previous.slice(ends[0].index + ends[0][0].length);
      next = before + region + after;
    } else {
      if(starts.length || ends.length)throw Error('资料索引的生成区边界不完整。');
      next = previous + (previous && !previous.endsWith('\n\n') ? '\n\n' : '') + region + '\n';
    }
    if (next === previous) break;
    if (await atomicWrite(filename,next,async()=>await read() === previous)) { changed = true; break; }
  }
  return changed;
}

// Drain outstanding writes before recovery or the next queued transaction can start.
async function finishWrites(writes) {
  const results = await Promise.allSettled(writes);
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
  return results.map(result => result.value);
}

export function emptyBoard(title = '一起从这里开始') {
  const id = randomUUID();
  return { version: 0, currentPageId: id, pages: [{ id, title, blocks: [], ink: [], notes: [], width: 1000, height: 720 }], updatedAt: now() };
}

export async function atomicWrite(filename, content, stillCurrent, signal) {
  await fs.mkdir(path.dirname(filename), { recursive: true });
  const temp = `${filename}.${process.pid}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await fs.open(temp, 'wx', 0o600);
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = null;
    if (stillCurrent && !(await stillCurrent())) return false;
    signal?.throwIfAborted();
    await fs.rename(temp, filename);
    return true;
  } finally {
    await handle?.close().catch(() => {});
    await fs.unlink(temp).catch(() => {});
  }
}

export function createStore({ dataDir = path.resolve('runtime-data-video') } = {}) {
  dataDir = path.resolve(dataDir);
  const stateFile = path.join(dataDir, 'state.json');
  const bootstrapFile = path.join(dataDir, BOOTSTRAP_MARKER);
  let state;
  let queue = Promise.resolve();
  let initialized = false;
  let initializePromise;
  const store = { dataDir, stateFile };

  const getTeacher = (draft, id) => {
    const teacher = draft.teachers.find(t => t.id === id) || draft.groups?.find(g => g.id === id);
    if (!teacher) throw Object.assign(new Error('没有找到这位老师'), { status: 404, code: 'TEACHER_NOT_FOUND' });
    return teacher;
  };
  const getCourse = (draft, id) => {
    const course = draft.courses.find(c => c.id === id);
    if (!course) throw Object.assign(new Error('没有找到这门课程'), { status: 404, code: 'COURSE_NOT_FOUND' });
    return course;
  };
  const advisorDir = path.join(dataDir,'headteacher');
  const locationRoot = (draft,item) => item.locationCourseId ? getCourse(draft,item.locationCourseId).workDir : advisorDir;
  const validRelative = relative => typeof relative==='string' && relative.split('/').every(part=>
    process.platform==='win32' ? isPathSegment(part) : part && part!=='.' && part!=='..' && !part.includes('\0'));
  const relocate = (item,root) => {
    if(!validRelative(item.relativePath) || item.textRelativePath && !validRelative(item.textRelativePath))
      throw new Error('资料路径无效。');
    item.path=path.join(root,item.relativePath);
    item.textPath=item.textRelativePath?path.join(root,item.textRelativePath):null;
  };
  const transferPrefix='.upload-transfer-';
  async function recoverTransfers(draft){
    for(const entry of await fs.readdir(dataDir,{withFileTypes:true})){
      if(!entry.name.startsWith(transferPrefix) ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(entry.name.slice(transferPrefix.length)))continue;
      if(!entry.isFile())throw Error('资料移动记录无效。');
      const journal=path.join(dataDir,entry.name);
      const {id,sha256,courseId,files}=JSON.parse(await fs.readFile(journal,'utf8'));
      const item=draft.advisorFiles.find(file=>file.id===id && file.sha256===sha256);
      if(!item || item.locationCourseId && item.locationCourseId!==courseId)
        throw Error('资料移动记录和当前归属不一致。');
      const course=getCourse(draft,courseId);
      for(const relative of files.reverse()){
        if(typeof relative!=='string' || !relative.split('/').every(isPathSegment))throw Error('资料移动记录路径无效。');
        const from=path.join(advisorDir,relative),to=path.join(course.workDir,relative);
        const exists=async filename=>await fs.lstat(filename).catch(error=>{if(error.code!=='ENOENT')throw error;});
        const [source,target]=await Promise.all([exists(from),exists(to)]);
        if(Boolean(source)===Boolean(target) || item.locationCourseId && !target)
          throw Error('资料移动未收口，请核对原件位置。');
        if(target && !item.locationCourseId){
          if(await fs.realpath(to)!==to || await fs.realpath(path.dirname(from))!==path.dirname(from))
            throw Error('无法恢复资料移动，文件路径已变更。');
          await fs.rename(to,from);
        }
      }
      await fs.unlink(journal);
    }
  }
  const agreementPath = course => path.join(course?.workDir ?? dataDir, 'AGENTS.md');
  const readDocument = (course, pending) => {
    const filename = agreementPath(course);
    return pending?.filename === filename ? pending : readAgreement(filename);
  };
  const agreementsFor = (course, pending) => ({
    global: agreementContent(readDocument(null, pending)?.markdown),
    ...(course && {course: agreementContent(readDocument(course, pending)?.markdown)}),
  });
  const onboardingView = (teacher, course) => ({
    ...teacher.onboarding,
    ...(teacher.onboarding?.inheritedPreferencesCapturedAt && {inheritedAgreements: {
      course: '', ...agreementsFor(course),
    }}),
  });
  const ensureDocs = (course, owner = course) => ensureAgreement(agreementPath(course),
    agreementSkeleton(course ? 'course' : 'global', course?.name));
  const agreementMetadata = (owner, filename, hash, timestamp) => {
    const previous = owner.agreementFile;
    owner.agreementFile = {path:path.relative(dataDir, filename), hash,
      updatedAt:previous?.hash === hash ? previous.updatedAt : timestamp};
  };
  const writeRoleFiles = async (teacher, dir, course) => {
    const templates = await roleTemplates(teacher.role);
    await finishWrites([
      writeManagedMarkdown(path.join(dir, 'skills', 'onboarding', 'SKILL.md'), templates.onboarding, `${course ? '课程' : '班主任'}对话初始化流程`),
      writeManagedMarkdown(path.join(dir, 'skills', 'teaching', 'SKILL.md'), templates.teaching, `${course ? '私教教学' : '班主任协调'}流程`),
    ]);
  };
  const ensureAdvisorRole = async teacher => {
    const filename = path.join(teacher.workDir, 'AGENTS.md');
    if (readAgreement(filename)) return false;
    const templates = await roleTemplates(teacher.role);
    await fs.mkdir(teacher.workDir, {recursive:true});
    return writeManagedMarkdown(filename,
      fillTemplate(templates.instructions, {TEACHER_ID:teacher.id}),
      'Mentory 班主任约定');
  };
  const ensureTeacherDocs = async (draft, teacher, course) => {
    const templates = await roleTemplates(teacher.role);
    const values = {
      TEACHER_NAME: teacher.name,
      TEACHER_ID: teacher.id,
      COURSE_NAME: course?.name.replace(/[\r\n]/g, ' '),
      COURSE_DESCRIPTION: course?.description || '按课程约定开展学习。',
      TEACHER_DESCRIPTION: teacher.description || '和同课老师一起，按课程约定承担本课日常教学。',
    };
    const dir = teacher.instructionDir;
    const files = [['identity.md', fillTemplate(templates.identity, values)]];
    if (course) {
      files.push(['AGENTS.md', fillTemplate(templates.teacherInstructions, values)]);
      for (const skill of ['onboarding', 'teaching']) {
        files.push([path.join('skills', skill, 'SKILL.md'), templates[skill]]);
      }
    }
    await finishWrites(files.map(([filename, content]) => ensureAgreement(path.join(dir, filename), content)));
    teacher.docsPending = false;
    teacher.docsSeededAt = draft.updatedAt;
  };
  const writeCourse = async (draft, course, pending) => {
    const dir = course.workDir;
    const members = courseMembers(draft, course.id);
    await finishWrites(['originals', 'extracted', 'boards'].map(name => fs.mkdir(path.join(dir, name), { recursive: true })));
    const entries = courseRecords(draft, course);
    const progress = courseProgress(entries) || {};
    const records = entries.filter(record => record.kind !== 'position');
    const classroomNames = new Map(members.map(member => [member.id, [member.avatar,member.name].filter(Boolean).join(' ')]));
    const conversationLink = record => {
      const teacherId=record.teacherId||course.teacherId;
      if(!classroomNames.has(teacherId)||!record.messageId||
         !draft.messages[teacherId]?.some(message=>message.id===record.messageId))return '';
      const source=members.length>1?'来源课堂：'+classroomNames.get(teacherId)+'\n':'';
      const address=[teacherId,record.messageId].map(id=>encodeURIComponent(id).replace(/[()]/g,c=>c==='('? '%28':'%29')).join('/');
      return '\n'+source+'[回到原对话](/#chat/'+address+')\n';
    };
    const position = '## 下次从这里继续\n\n' + (progress.markdown || '尚未约定下次从哪里继续。');
    const learning = `# ${course.name}：学习进度与记录\n\n${position}\n\n## 学习记录\n\n只记录实际尝试与反馈；老师给出解释不代表学生已经掌握。\n\n${records.map(r => `## ${r.createdAt} · ${r.showcase ? '示范课堂 · ' : ''}${r.title || '本次学习'}\n\n${r.summary || r.text || ''}\n${(r.attempt) ? `\n学生原答：${r.attempt}\n` : ''}${r.hints ? `\n已给提示：${typeof r.hints === 'string' ? r.hints : r.hints.join('；')}\n` : ''}${r.unresolved ? `\n未解决：${typeof r.unresolved === 'string' ? r.unresolved : r.unresolved.join('；')}\n` : ''}${r.nextStep ? `\n下次继续：${r.nextStep}\n` : ''}${r.revisit ? `\n回到课程主线时可复习：${r.revisit}\n` : ''}${conversationLink(r)}${r.submissionUrl ? `\n[提交画面](${r.submissionUrl})\n` : ''}${r.sources && (!Array.isArray(r.sources) || r.sources.length) ? `\n材料出处：${learningSourcesMarkdown(r.sources, course.materials, markdownPath)}\n` : ''}`).join('\n') || '尚无学习记录。\n'}`;
    const files = ['AGENTS.md', 'INDEX.md', 'LEARNING.md'];
    const changed = await finishWrites([
      pending?.filename === agreementPath(course) ? false : ensureDocs(course),
      writeCourseIndex(course),
      writeProjection(path.join(dir, 'LEARNING.md'), learning, {preserveManual:true}),
      ...members.map(t => {
        const boardId = isPathSegment(t.id + '.json') ? t.id : teacherSegment(t.id);
        return writeProjection(path.join(dir, 'boards', t.id === course.teacherId ? 'current.json' : boardId + '.json'), JSON.stringify(draft.boards[t.id], null, 2));
      }),
    ]);
    await writeRoleFiles(getTeacher(draft, course.teacherId), dir, course);
    return { files, repaired: files.filter((_, i) => changed[i]) };
  };
  const projectWorkspace = async (draft, pending) => {
    await finishWrites([
      ...draft.courses.map(course => writeCourse(draft, course, pending)),
      writeRoleFiles(getTeacher(draft, 'advisor'), path.join(dataDir, 'headteacher')),
      ensureAdvisorRole(getTeacher(draft, 'advisor')),
      writeProjection(path.join(advisorDir, 'INDEX.md'), `# 班主任文件\n\n${draft.advisorFiles.filter(item=>!item.locationCourseId).map(m=>`- [${m.name.replace(/[\r\n]/g, ' ')}](${markdownPath(m.relativePath)})\n  SHA-256：${m.sha256}`).join('\n')}\n`, {preserveManual:true}),
    ]);
    await finishWrites(draft.teachers.filter(teacher => teacher.docsPending).map(teacher =>
      ensureTeacherDocs(draft, teacher, teacher.courseId ? getCourse(draft, teacher.courseId) : null)));
  };
  const agreementConflict = () => Object.assign(new Error('这份约定已在别处更新，请重新读取后再保存。'),
    {status:409, code:'AGREEMENT_CONFLICT'});
  const assertAgreementHash = ({filename, expectedHash}) => {
    if ((readAgreement(filename)?.hash ?? null) !== expectedHash) throw agreementConflict();
  };
  const persist = async (draft, pending, {signal,beforeCommit}={}) => {
    draft.updatedAt = now();
    let temp, stateCommitted = false;
    const previousCourses=new Set((state?.courses||[]).map(course=>course.id));
    const previousTeachers=new Set((state?.teachers||[]).map(teacher=>teacher.id));
    const newDirs=[...draft.courses.filter(course=>!previousCourses.has(course.id)).map(course=>course.workDir),
      ...draft.teachers.filter(teacher=>!previousTeachers.has(teacher.id)).map(teacher=>teacher.instructionDir)]
      .filter(directory=>directory&&path.resolve(directory).startsWith(dataDir+path.sep));
    try {
      if (pending?.changed) temp = await stageAgreement(pending.filename, pending.markdown);
      if (pending?.filename !== agreementPath(null)) await ensureDocs(null, draft);
      await projectWorkspace(draft, pending);
      for (const course of draft.courses) {
        syncWelcome(draft, course, Object.values(agreementsFor(course, pending)));
      }
      for (const course of [null, ...draft.courses]) {
        const document = readDocument(course, pending);
        agreementMetadata(course || draft, agreementPath(course), document.hash, draft.updatedAt);
      }
      if (pending) assertAgreementHash(pending);
      await atomicWrite(stateFile, JSON.stringify(draft, null, 2), beforeCommit && (async()=>{
        await beforeCommit();
        return true;
      }), signal);
      stateCommitted = true;
      if (pending) {
        assertAgreementHash(pending);
        if (temp) await fs.rename(temp, pending.filename);
      }
      state = draft;
    } catch (error) {
      if (stateCommitted) {
        try { await atomicWrite(stateFile, JSON.stringify(state, null, 2)); }
        catch (rollbackError) { throw new AggregateError([error, rollbackError], '无法恢复先前的学习状态。'); }
      }
      if (initialized) await projectWorkspace(state, pending).catch(() => {});
      for (const directory of newDirs) await fs.rm(directory,{recursive:true,force:true}).catch(()=>{});
      throw error;
    } finally {
      if (temp) await fs.unlink(temp).catch(() => {});
    }
  };
  store.init = () => initializePromise ||= (async () => {
    await assertVideoWorkspace(dataDir);
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
    try {
      state = JSON.parse(await fs.readFile(stateFile, 'utf8'));
      if(state.schemaVersion!==3)throw Error('请选择新建的学习空间。');
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`课程状态文件无法读取，请保留 ${stateFile} 并恢复备份：${error.message}`);
      const existing = await dataBearingWorkspace(dataDir);
      const bootstrap = await fs.stat(bootstrapFile).then(() => true, () => false);
      if (existing.length && !bootstrap) throw missingStateError(dataDir, existing);
      await fs.writeFile(bootstrapFile, JSON.stringify({startedAt: now()}), {mode:0o600});
      const timestamp = now();
      state = {
        schemaVersion: 3, workspaceId:randomUUID(), createdAt: timestamp, updatedAt: timestamp,
        teachers: [{ id: 'advisor', name: '班主任', role: 'advisor', title: '全科协调 · 学习安排', subtitle: '一起安排下一步', avatar: 'M', color: '#557467', courseId: null, workDir: advisorDir, docsPending:true, createdAt: timestamp, updatedAt: timestamp, preferencesVersion: 0 }],
        courses: [], advisorFiles: [], groups: [], preferencesVersion: 0,
        videoClassrooms:{rooms:{},jobs:{},work:{}},
        plan: { items: [], updatedAt: timestamp }, config: {agentAccess:defaultAgentAccess},
        messages: { advisor: [] },
        boards: { advisor: emptyBoard('学习安排') }, runs: {}, sessions: {}, learningRecords: {}, operations: {},
      };
    }
    state.advisorFiles ??= [];
    if(!state.workspaceId)throw Error('学习空间编号缺失。');
    for(const course of state.courses){
      if(!isPathSegment(course.id) || !isPathSegment(course.directoryName))throw Error('课程目录无效。');
      course.workDir=path.join(dataDir,course.directoryName);
      if(await fs.realpath(course.workDir).catch(()=>null)!==path.join(await fs.realpath(dataDir),course.directoryName))
        throw Error('课程实际目录无效。');
      const mounts=new Map([...(course.collectionHistory??[]),...(course.collections??[])].filter(c=>c.mount).map(c=>[c.id,c.mount]));
      for(const material of [...course.materials,...(course.materialHistory??[]),...(state.materialTrash?.[course.id]??[])]){
        // Old revisions wrote a snapshot path even when their bytes were mounted.
        const location=material.locations?.find(loc=>mounts.has(loc.collection) &&
          material.relativePath==='source-collections/'+loc.collection+'/'+loc.relative);
        if(location)material.relativePath=mounts.get(location.collection)+'/'+location.relative;
        relocate(material,course.workDir);
      }
    }
    for(const material of [...state.advisorFiles,...(state.materialTrash?.advisor??[])])
      relocate(material,locationRoot(state,material));
    await recoverTransfers(state);
    for(const teacher of state.teachers){
      teacher.workDir=teacher.courseId ? getCourse(state,teacher.courseId).workDir : advisorDir;
      teacher.instructionDir=teacherInstructionDir(teacher);
    }
    interruptVideoClassrooms(state);
    for (const run of Object.values(state.runs)) {
      if (activeStatus.has(run.status)) Object.assign(run, {status:'interrupted',finishedAt:now(),
        errorCode:'SERVICE_SHUTDOWN'});
    }
    await ensureDocs(null,state);
    await ensureMemoryMainFiles(dataDir, {botIds:state.teachers.map(teacher=>teacher.runtimeBotId)});
    await persist(state);
    await fs.rm(bootstrapFile, {force:true});
    initialized = true;
    return store;
  })().catch(error => { initializePromise = undefined; throw error; });
  store.mutate = (fn,rollbackFiles,{signal,beforeCommit}={}) => {
    const operation = queue.then(async () => {
      if (!initialized) await store.init();
      signal?.throwIfAborted();
      const draft = copy(state);
      let pending;
      try {
        const result = await fn(draft, agreement => { pending = agreement; });
        await persist(draft, pending, {signal,beforeCommit});
        return copy(result);
      } catch (error) {
        await rollbackFiles?.();
        throw error;
      }
    });
    queue = operation.catch(() => {});
    return operation;
  };
  store.videoClassrooms=videoClassroomMethods(store,()=>state);
  // Called after createApp takes the data lock. A reused Store gets a fresh
  // edit lifetime; callers still holding the closed app's handle stay stopped.
  store.openVideoClassrooms=()=>{
    if(store.videoClassrooms.editsStopped)store.videoClassrooms=videoClassroomMethods(store,()=>state);
    return store.videoClassrooms;
  };
  store.flush = () => queue;
  store.ensureTeacherWorkspace = teacherId => {
    const operation = queue.then(async () => {
      if (!initialized) await store.init();
      const teacher = getTeacher(state, teacherId);
      const recreatedGlobal = await ensureDocs(null, state);
      if (teacher.courseId) {
        const course = getCourse(state, teacher.courseId);
        const result = await writeCourse(state, course);
        await ensureTeacherDocs(state, copy(teacher), course);
        if (recreatedGlobal || result.repaired.includes('AGENTS.md')) await persist(copy(state));
        return result;
      }
      if (recreatedGlobal) await persist(copy(state));
      await writeRoleFiles(teacher, teacher.workDir);
      const changed = await ensureAdvisorRole(teacher);
      await ensureTeacherDocs(state, copy(teacher), null);
      return { files: ['AGENTS.md'], repaired: changed ? ['AGENTS.md'] : [] };
    });
    queue = operation.catch(() => {});
    return operation;
  };
  store.getRecentClassroomExchanges = (courseId, teacherId, since) => {
    const course = getCourse(state, courseId);
    if (teacherId && getTeacher(state, teacherId).courseId !== courseId) throw Object.assign(new Error('老师不属于当前课程。'), {status:400});
    return recentClassroomExchanges(state, course, teacherId, since);
  };
  store.hasShowcase = teacherId => {
    const conversations = teacherId === 'advisor' ? Object.values(state.messages) : [state.messages[teacherId] || []];
    return conversations.some(messages => messages.some(message => message.source?.kind === 'showcase-student'));
  };
  store.getSnapshot = () => copy(state);
  const courseView = course => ({ ...copy(course), archived: course.archived === true, archiveRevision:course.archiveRevision??0,
    progress: courseProgress(courseRecords(state, course)), agreement: readDocument(course)?.markdown ?? '' });
  store.getAgreements = (courseId,limit) => agreementSections(agreementsFor(courseId ? getCourse(state, courseId) : null), limit);
  store.ownedWorkspaceDocuments = () => [
    'AGENTS.md', 'headteacher/INDEX.md',
    ...state.courses.flatMap(course=>['AGENTS.md','LEARNING.md'].map(file=>path.join(course.directoryName,file))),
    ...state.teachers.flatMap(teacher=>['AGENTS.md','identity.md'].map(file=>
      path.relative(dataDir,path.join(teacher.instructionDir,file)))),
  ];
  store.getCourseDirectory = () => state.courses.map(({id,name,teacherId,archived}) => ({id, name, teacherId, archived: archived === true}));
  store.getCourseProgressSummaries = () => state.courses.filter(course => !course.archived).map(course => ({
    id: course.id, name: course.name, continuation: (store.getTeachingProgress(course.id,'advisor')?.markdown || '').slice(0,600),
    latest: latestLearningReference(state,course.id,{shared:true})?.preview,
  }));
  store.getHandoff = (courseId,options) => {
    const course = getCourse(state, courseId);
    return handoffText(state, course, {...options, agreements:options?.includeAgreements === false ? [] : Object.values(agreementsFor(course))});
  };
  store.getWorkspace = () => ({id:state.workspaceId,
    showcase:state.workspaceKind==='teaching-showcase' || (state.messages.advisor||[]).some(message=>message.source?.kind==='showcase-student')});
  const teacherView = teacher => ({...copy(teacher), ...(teacher.onboarding && {onboarding:onboardingView(teacher, teacher.courseId ? getCourse(state, teacher.courseId) : null)}), recentTopic:lastTopic(state.messages[teacher.id]),
    lastStudentAt:state.messages[teacher.id]?.findLast(message=>message.role==='user' && message.source?.kind!=='delegation')?.createdAt});
  store.getState = () => ({ workspace:store.getWorkspace(), activity: activityByDay(state), teachers: state.teachers.map(teacherView), groups:copy(state.groups), courses: state.courses.map(courseView), agreement: readDocument(null)?.markdown ?? '', advisorFiles: store.getAdvisorFiles(), advisorLibrary: copy(state.advisorLibrary||{}), preferencesVersion: state.preferencesVersion, plan: copy(state.plan), config: copy(state.config), running: copy(Object.values(state.runs).filter(r => activeStatus.has(r.status))) });
  store.getTeacher = id => teacherView(getTeacher(state, id));
  store.readTeacherDocument = (teacherId, kind) => {
    if (kind !== 'identity' && kind !== 'agents') throw new Error('未知的老师文件类型。');
    const filename = kind === 'identity' ? 'identity.md' : 'AGENTS.md';
    return readAgreement(path.join(getTeacher(state, teacherId).instructionDir, filename))?.markdown ?? '';
  };
  store.getCourseTeachers = courseId => courseMembers(state, getCourse(state, courseId).id).map(teacherView);
  store.getCourse = id => courseView(getCourse(state, id));
  const messageView = message => {
    if(!message)return;
    const {attachments,...visible}=message;
    if(attachments)visible.attachments=attachments.map(file=>store.resolveMessageAttachment(file));
    if(visible.references)visible.references=visible.references.map(ref=>{
      if(ref.courseId!=='advisor')return ref;
      const current=findAdvisorFile(ref.materialId,{includeMoved:true});
      if(!current?.locationCourseId || current.sha256!==ref.sha256)return ref;
      return {...ref,url:current.url,...(ref.kind==='image' && ref.scope==='file' && {imagePath:current.path})};
    });
    return copy(visible);
  };
  store.getMessage = (teacherId,messageId) => messageView(state.messages[teacherId]?.find(item=>item.id===messageId));
  store.getMessages = id => { getTeacher(state, id); return (state.messages[id]||[]).map(messageView); };
  store.hasPublishedCard = (teacherId,kind,id) => (state.messages[teacherId]??[]).some(message=>{
    if(message.role!=='assistant')return false;
    const matches=kind==='question' ? message.question?.id===id : message.views?.some(view=>view.id===id&&view.interactive);
    if(!matches)return false;
    const run=state.runs[message.runId];
    return !run || run.status==='complete';
  });
  store.previousNoteIds = (teacherId,messageId) => {
    const messages=state.messages[teacherId]||[];
    const at=messages.findIndex(m=>m.id===messageId);
    for(let i=at-1;i>=0;i--){
      const message=messages[i];
      if(message.role==='user' && Array.isArray(message.submission?.board?.pages))
        return new Set(message.submission.board.pages.flatMap(p=>(p.notes??[]).map(n=>n.id)));
    }
    return new Set();
  };
  store.listBoardSubmissions = (teacherId,beforeMessageId) => submissionIndex(state.messages[teacherId] || [],beforeMessageId);
  store.getBoard = id => { getTeacher(state, id); return copy(state.boards[id]); };
  store.getBoardEdit = (id,operationId) => copy(state.operations[`board:${id}:${operationId}`]?.editReceipt
  );
  store.getUsageRoster = () => {
    const names=new Map(state.courses.map(course=>[course.id,course.name]));
    const contact=teacher=>({id:teacher.id,name:teacher.name,course:names.get(teacher.courseId)||'',courseId:teacher.courseId??null});
    const replies=new Map();
    // Private turns mirror one receipt on their reply. Group lines can have
    // several authors, so only an explicit whole-run receipt is a safe fallback.
    for(const teacher of state.teachers)for(const msg of state.messages[teacher.id]||[]){
      if(msg.role==='assistant' && msg.runId && msg.usage)replies.set(msg.runId,msg);
    }
    return {
      teachers:state.teachers.map(t=>({...contact(t),botId:t.runtimeBotId,
        sessions:[t.upstreamSessionId,...(state.sessions?.[t.id]||[]).map(s=>s.sessionId)].filter(Boolean)})),
      groups:state.groups.map(g=>({...contact(g),roomId:g.runtimeRoomId})),
      completed:Object.values(state.runs).filter(r=>r.status==='complete').map(r=>{
        const msg=replies.get(r.id);
        return {contact:r.teacherId,date:r.finishedAt||r.createdAt,model:r.modelSelection?.model||msg?.modelSelection?.model||msg?.source?.model,
          usage:(!r.retryOf&&r.usage)||msg?.usage||undefined};
      }),
    };
  };
  store.getRun = id => copy(state.runs[id] || null);
  store.getContinuationSessions = () => Object.values(state.runs).flatMap(run=>run.continuationSessionId?[run.continuationSessionId]:[]);
  store.getScheduledRuns = () => copy(Object.values(state.runs).filter(run => run.origin === scheduledOrigin && run.status === scheduledPending));
  store.getLearningRecords = id => courseRecords(state, getCourse(state, id)).filter(record => record.kind !== 'position')
    .map(record=>copy(publicLearningRecord(record,state)));
  store.getPublishedLearningRecord = (courseId,id) => copy(publishedLearningRecord(state,getCourse(state,courseId),id));
  store.getTeachingRecords = (courseId,teacherId) => learningRecordsForTeacher(store.getLearningRecords(courseId),teacherId);
  const progressView=(draft,course,teacherId)=>{
    const records=teacherId?learningRecordsForTeacher(courseRecords(draft,course),teacherId):courseRecords(draft,course);
    const progress=courseProgress(records);
    const position=records.findLast(record=>record.kind==='position');
    return {progress,version:[position?.id ?? null,progress?.markdown ?? '']};
  };
  store.getTeachingProgress = (courseId,teacherId) => courseProgress(learningRecordsForTeacher(
    courseRecords(state,getCourse(state,courseId)),teacherId));
  store.readTeachingProgress = (courseId,teacherId) => progressView(state,getCourse(state,courseId),teacherId);
  // Retries share a student submission and its record identity.
  const turnOrigin = (draft,id) => {
    let run=draft.runs[id];
    const visited=new Set();
    while (run?.retryOf && !visited.has(run.id)) {
      visited.add(run.id);
      const prior=draft.runs[run.retryOf];
      if (!prior || prior.teacherId!==run.teacherId || prior.userMessageId!==run.userMessageId) break;
      run=prior;
    }
    return run?.id || id;
  };
  store.turnOrigin = id => turnOrigin(state,id);
  const turnRecords = (draft,teacherId,runId) => {
    const origin=turnOrigin(draft,runId);
    const courseId=getTeacher(draft,teacherId).courseId;
    return origin ? (draft.learningRecords[courseId] || []).filter(r=>r.teacherId===teacherId && learningOrigin(r)===origin) : [];
  };
  store.getTurnRecords = (teacherId,runId) => turnRecords(state,teacherId,runId).map(r=>({...copy(publicLearningRecord(r,state)),revision:learningRevision(r)}));
  store.getAdvisorFiles = () => copy(state.advisorFiles.filter(file=>!file.locationCourseId));
  store.getAdvisorDirectory = () => advisorDirectory(copy(state.advisorLibrary),store.getAdvisorFiles(),advisorDir);
  const findAdvisorFile = (id,{includeTrash=false,includeMoved=false}={}) => {
    const file=state.advisorFiles.find(item=>item.id===id && (includeMoved || !item.locationCourseId)) || (includeTrash && state.materialTrash?.advisor?.find(item=>item.id===id));
    if(!file)return;
    const root=locationRoot(state,file);
    const original=path.resolve(root,file.relativePath || '');
    const extracted=file.textRelativePath?path.resolve(root,file.textRelativePath):null;
    if(!original.startsWith(path.join(root,'originals')+path.sep) || extracted&&!extracted.startsWith(path.join(root,'extracted')+path.sep))return;
    return {...copy(file),path:original,textPath:extracted};
  };
  store.getAdvisorMaterial = (id,options) => findAdvisorFile(id,{includeTrash:options?.includeTrash});
  store.findUploadedOriginal = id => findAdvisorFile(id,{includeMoved:true});
  store.resolveMessageAttachment = file => {
    if(file.groupDelivery)return {...file,path:path.join(dataDir,file.relativePath)};
    const current=file.courseId ? state.courses.find(course=>course.id===file.courseId)?.materials.find(record=>record.id===file.id)
      ?? state.materialTrash?.[file.courseId]?.find(record=>record.id===file.id)
      : findAdvisorFile(file.id,{includeTrash:true,includeMoved:true});
    if(current?.sha256!==file.sha256)return file;
    return {...file,path:current.path,textPath:current.textPath,url:current.url,...(current.locationCourseId && {locationCourseId:current.locationCourseId})};
  };
  store.moveAdvisorFile = (source,target,{register=false,signal}={}) => {
    const moved=[];
    const journal=path.join(dataDir,transferPrefix+randomUUID());
    const files=[];
    return store.mutate(async draft=>{
      signal?.throwIfAborted();
      const item=draft.advisorFiles.find(row=>row.id===source.id&&row.sha256===source.sha256);
      if(!item)throw uploadError('要移动的原件已变更。',409,'ORIGINAL_CHANGED');
      const course=getCourse(draft,target);
      if(course.archived)throw uploadError('课程已归档，恢复后可以继续登记。',403,'UPLOAD_TARGET_UNAVAILABLE');
      if(item.locationCourseId && item.locationCourseId!==course.id)
        throw uploadError('原件已归属另一门课程。',409,'MATERIAL_TARGET_CHANGED');
      if(!item.locationCourseId){
        if(item.path!==source.path)throw uploadError('要移动的原件已变更。',409,'ORIGINAL_CHANGED');
        if(!item.directory){
          const {verifyEvidenceFile}=await import('./submission-evidence.mjs');
          if((await verifyEvidenceFile(dataDir,item.path,item.sha256)).problem)
            throw uploadError('要移动的原件已变更。',409,'ORIGINAL_CHANGED');
        }
        async function move(relative){
          const from=path.join(advisorDir,relative),to=path.join(course.workDir,relative);
          if(await fs.realpath(from)!==from)throw uploadError('文件路径已变更。',409,'ORIGINAL_CHANGED');
          await fs.mkdir(path.dirname(to),{recursive:true});
          if(await fs.realpath(path.dirname(to))!==path.dirname(to))
            throw uploadError('目标目录已变更。',409,'MATERIAL_LINK');
          const existing=await fs.lstat(to).catch(error=>{if(error.code!=='ENOENT')throw error;});
          if(existing)throw uploadError('目标位置已有文件，请核对后继续。',409,'MATERIAL_TARGET_EXISTS');
          signal?.throwIfAborted();
          files.push(relative);
          await atomicWrite(journal,JSON.stringify({id:item.id,sha256:item.sha256,courseId:course.id,files}));
          await fs.rename(from,to);
          moved.push([from,to]);
        }
        if(item.directory){
          const {verifyUploadedDirectory}=await import('./directory-attachments.mjs');
          await verifyUploadedDirectory(dataDir,item,signal);
          const parent=path.dirname(item.relativePath);
          await move(parent);
          await move(parent+'.json');
        }else{
          await move(item.relativePath);
          if(item.textRelativePath)await move(item.textRelativePath);
        }
        item.locationCourseId=course.id;
        relocate(item,course.workDir);
        item.url=item.directory?'/api/materials/directory?'+new URLSearchParams({courseId:course.id,id:item.id}):
          '/files/courses/'+encodeURIComponent(course.id)+'/'+markdownPath(item.relativePath);
      }
      const registered=register && !course.materials.some(record=>record.id===item.id);
      if(registered){
        const {locationCourseId,indexSection,...record}=item;
        course.materials.push({...record,courseId:course.id});
      }
      return {...item,courseId:course.id,teacherId:course.teacherId,duplicate:!moved.length,registered:Number(registered)};
    },async()=>{
      for(const [from,to] of moved.reverse())await fs.rename(to,from);
      if(files.length)await fs.rm(journal,{force:true});
    }).then(async result=>{
      if(files.length)await fs.rm(journal,{force:true});
      return result;
    });
  };
  store.isUploadedOriginal = (courseId,relative) => state.advisorFiles.some(file=>file.locationCourseId===courseId && file.relativePath===relative);
  store.getCourseUploadedOriginalByPath = (courseId,filename) => copy(state.advisorFiles.find(file=>
    file.locationCourseId===courseId && file.path===filename));
  store.getCourseUploadedOriginal = (courseId,id) => {
    const file=findAdvisorFile(id,{includeMoved:true});
    return file?.locationCourseId===courseId ? file : undefined;
  };
  store.hasSourceCollection = (courseId, id) => {
    const course=state.courses.find(c=>c.id===courseId);
    return !!(course?.collections?.some(c=>c.id===id) || course?.collectionHistory?.some(c=>c.id===id));
  };
  store.hasCourse = id => state.courses.some(course => course.id === id);
  store.getMaterialTrash = courseId => (state.materialTrash?.[courseId || 'advisor'] || []).map(({ id, name, url, sha256, removedAt, size, removedIn, indexSection }) => ({ id, name, url, sha256, removedAt, size, ...(removedIn?{removedIn}:{}), ...(!courseId && typeof indexSection==='string'?{indexSection}:{}) }));
  store.materialFileInfo = (courseId, relative) => {
    const active = courseId ? state.courses.find(course => course.id === courseId)?.materials : state.advisorFiles;
    const history=courseId && state.courses.find(course=>course.id===courseId)?.materialHistory;
    const originals=courseId && state.advisorFiles.filter(file=>file.locationCourseId===courseId);
    for (const items of [active, state.materialTrash?.[courseId || 'advisor'], history, originals || []]) {
      const file = items?.find(m => (courseId || !m.locationCourseId) &&
        (m.relativePath === relative || m.textRelativePath === relative));
      if (file) return { name: file.relativePath === relative ? file.name : path.basename(relative) };
    }
    return null;
  };
  store.getTeacherView = id => {
    const teacher = store.getTeacher(id);
    const messages = store.getMessages(id);
    for(const message of messages){
      if(message.role==='assistant' && message.text)message.text=visibleAssistantText(message.text);
      const run=message.role==='assistant'?state.runs[message.runId]:undefined;
      if(message.error)message.error=studentRunError({
        status:'error',error:message.error,errorCode:message.errorCode??message.error?.code,
      });
      if(run?.teacherId===id)Object.assign(message,assistantProcessing(run,teacher.role!=='group'));
    }
    const attempts=new Map();
    const handoffs=new Map();
    for(const run of Object.values(state.runs)){
      const transfer=run.delegation;
      if(transfer?.kind==='course-handoff' && transfer.fromTeacherId===id){
        const reply=run.status==='complete' && state.messages[run.teacherId]?.find(message=>
          message.id===run.assistantMessageId && message.runId===run.id && message.status==='complete');
        const receipts=handoffs.get(transfer.sourceMessageId)??[];
        receipts.push({id:run.id,teacherId:run.teacherId,status:run.status,stuckPoint:transfer.stuckPoint,page:transfer.page,
          ...(reply && {reply:{id:reply.id,text:reply.text}})});
        handoffs.set(transfer.sourceMessageId,receipts);
      }
      if(run.teacherId!==id || run.delegation || !run.userMessageId)continue;
      const previous=attempts.get(run.userMessageId);
      if(!previous || (run.createdAt??'')>=(previous.createdAt??''))attempts.set(run.userMessageId,run);
    }
    for(const message of messages){
      if(handoffs.has(message.id))message.handoffs=handoffs.get(message.id);
      const delivery=message.source?.kind==='course-handoff-incoming' && state.runs[message.runId]?.delegation;
      if(delivery?.kind==='course-handoff')message.courseLinks=[{teacherId:delivery.fromTeacherId,messageId:delivery.sourceMessageId,label:'查看学生原答'}];
      const run=message.role==='user' && attempts.get(message.id);
      if(teacher.role!=='group' && recoverableLesson(run))
        message.recovery={id:run.id,status:run.status,error:studentRunError(run),code:run.errorCode};
    }
    if (teacher.role==='group') return {teacher,course:store.getCourse(teacher.courseId),messages,board:null,run:studentRunView(Object.values(state.runs).filter(r=>r.teacherId===id).at(-1)||null)};
    if (teacher.courseId) {
      const board=state.boards[id];
      for (const message of messages) {
        if (message.role!=='assistant') continue;
        for (const {pageId,blockId} of state.runs[message.runId]?.widgetTargets || []) {
          const block=board.pages.find(p=>p.id===pageId)?.blocks.find(b=>b.id===blockId && b.widget);
          if (block) (message.boardLinks ||= []).push({pageId,blockId,label:block.title || block.widget.title || '互动教具'});
        }
      }
    }
    const receipt = teacher.onboarding?.receipt;
    const replies = new Map(messages.filter(message => message.role === 'assistant' && message.runId).map(message => [message.runId, message]));
    if(id==='advisor')for(const [runId,reply] of replies){
      if(reply.status!=='complete')continue;
      const origin=state.runs[turnOrigin(state,runId)]??state.runs[runId];
      if(!origin || origin.teacherId!==id)continue;
      const actual=origin.createdCourseIds;
      const courses=actual?.length ? actual.map(courseId=>state.courses.find(item=>item.id===courseId))
        : receipt?.messageId===origin.userMessageId ? receipt.courses : [];
      for(const course of courses??[]){
        if(course && !reply.courseLinks?.some(link=>link.teacherId===course.teacherId))
          (reply.courseLinks??=[]).push({teacherId:course.teacherId,label:'进入'+course.name+'私教'});
      }
    }
    const linkConsultation = (reply,child)=>{
      if (!reply || !child || (child.status !== 'complete' && !child.advisorDocument)) return;
      const target = getTeacher(state, child.teacherId);
      const threadLink = target.role === 'group' || child.status !== 'complete';
      (reply.courseLinks ||= []).push({teacherId:target.id, messageId:threadLink?child.userMessageId:child.assistantMessageId,
        label:threadLink?'打开'+target.name:'查看'+target.name+'的答复'});
    };
    for (const child of Object.values(state.runs)) {
      if(child.parentRunId)linkConsultation(replies.get(child.parentRunId),child);
    }
    for (const [runId,reply] of replies) {
      for(const childId of state.runs[runId]?.reusedConsultations || [])linkConsultation(reply,state.runs[childId]);
    }
    return { teacher, latestLearningRecord: teacher.courseId ? latestLearningReference(state,teacher.courseId) : null, handoff: teacher.courseId ? store.getHandoff(teacher.courseId) : null, course: teacher.courseId ? store.getCourse(teacher.courseId) : null, messages, board: store.getBoard(id), run:studentRunView(Object.values(state.runs).filter(r => r.teacherId === id).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))[0] || null) };
  };
  const registerTutor = (draft, course, {id, name, description = '', teachingGuidance = '', addedBy = 'advisor'}) => {
    const members = courseMembers(draft, course.id);
    const avatars = new Set(members.map(member => member.avatar));
    const avatar = tutorMarks.find(mark => !avatars.has(mark)) || String(members.length + 1);
    const timestamp = now();
    const teacher = {id, courseId:course.id, workDir:course.workDir, name, description, role:'tutor', title:course.name, subtitle:description, avatar, createdAt:timestamp, updatedAt:timestamp, preferencesVersion:draft.preferencesVersion};
    teacher.instructionDir = teacherInstructionDir(teacher);
    teacher.docsPending = true;
    if (teachingGuidance) teacher.teachingGuidance = teachingGuidance;
    if (teachingGuidance) teacher.guidanceAgreementVersion = draft.preferencesVersion;
    draft.teachers.push(teacher);
    const primary = course.teacherId === id;
    const opening = primary ? handoffText(draft, course, {opening:true, agreements:Object.values(agreementsFor(course))}) : [
      `「${name}」已加入「${course.name}」。`,
      description,
      handoffText(draft, course, {compact:true}),
    ].filter(Boolean).join('\n\n');
    draft.messages[id] = [{id:'welcome-' + id, role:'assistant', source:{kind:addedBy==='advisor'?'advisor-handoff':'teacher-handoff',fromTeacherId:addedBy}, text:opening, status:'complete', createdAt:timestamp}];
    draft.boards[id] = emptyBoard(course.name);
    return teacher;
  };
  const upsertCourse = async (draft, { name, teacherName, description = '', handoff = '', teachingGuidance }) => {
    name = String(name || '').trim();
    if (!name || name.length > 100) throw Object.assign(new Error('课程名称应为 1 至 100 字'), { status: 400 });
    const existing = draft.courses.find(c => c.name.normalize('NFKC').toLowerCase() === name.normalize('NFKC').toLowerCase());
    if (typeof description !== 'string' || typeof handoff !== 'string') throw Object.assign(new Error('课程说明与交接需要使用文字'), { status: 400 });
    const guidance = tutorGuidance(teachingGuidance);
    if (existing) return { course: existing, teacher: getTeacher(draft, existing.teacherId), existing: true };
    const id = `${slug(name)}-${randomUUID().slice(0, 8)}`;
    const teacherId = `tutor-${id}`;
    const timestamp = now();
    if(/[\u0000-\u001f]/u.test(name))throw managementError('课程名称应使用单行文字。');
    const tutor=tutorName(teacherName,defaultTutorName);
    const reserved=['headteacher','harness','submissions','state.json','agents.md'];
    const directoryName=isPathSegment(name) && !name.startsWith('.') && !reserved.includes(name.toLowerCase()) ? name : id;
    const workDir=path.join(dataDir,directoryName);
    await fs.mkdir(workDir,{mode:0o700}).catch(error=>{
      if(error.code==='EEXIST')throw managementError('学习空间中已有同名文件或目录。',409);
      throw error;
    });
    const course = { id, name, directoryName, description: description.trim(), handoff: handoff.trim(), teacherId, workDir, materials: [], createdAt: timestamp, updatedAt: timestamp };
    draft.courses.push(course);
    const teacher = registerTutor(draft, course, {id:teacherId, name:tutor, teachingGuidance:guidance});
    assignCourseAccents(draft.courses);
    draft.learningRecords[id] = [];
    return { course, teacher };
  };
  store.createCourse = (args,{runId}={}) => store.mutate(async draft => {
    const result=await upsertCourse(draft,args);
    const run=draft.runs[runId];
    if(!result.existing && run?.teacherId==='advisor' && run.userMessageId && !run.continuation){
      const origin=draft.runs[turnOrigin(draft,runId)]??run;
      const ids=(origin.createdCourseIds??=[]);
      if(!ids.includes(result.course.id))ids.push(result.course.id);
    }
    return result;
  });
  store.addCourseTeacher = (courseId, {name, description = '', teachingGuidance, operationId, addedBy = 'advisor'} = {}) => store.mutate(draft => {
    const course = getCourse(draft, courseId);
    name = tutorName(name, defaultTutorName);
    if (typeof description !== 'string' || description.length > 2400) throw Object.assign(new Error('老师的分工应为 2400 字以内的文字。'), {status:400});
    description = description.trim();
    const guidance = tutorGuidance(teachingGuidance);
    if (operationId !== undefined && (typeof operationId !== 'string' || !operationId.trim() || operationId.length > 512)) throw Object.assign(new Error('本次添加标识无效。'), {status:400});
    const key = operationId && 'add-teacher:' + course.id + ':' + operationId;
    const previous = key && draft.operations[key];
    if (previous) {
      if (previous.name !== name || previous.description !== description || (previous.teachingGuidance || '') !== guidance) {
        throw Object.assign(new Error('同一添加操作已用于不同的老师资料。请先查看名册。'), {status:409});
      }
      return getTeacher(draft, previous.teacherId);
    }
    const teacher = registerTutor(draft, course, {id:'tutor-' + randomUUID(), name, description, teachingGuidance:guidance, addedBy});
    if (key) draft.operations[key] = {teacherId:teacher.id, name, description, ...(guidance ? {teachingGuidance:guidance} : {})};
    course.updatedAt = teacher.createdAt;
    return teacher;
  });
  store.setTeacherGuidance = (courseId, teacherId, {teachingGuidance, expected}) => store.mutate(draft => {
    const teacher = getTeacher(draft, teacherId);
    if (teacher.role !== 'tutor' || teacher.courseId !== courseId) {
      throw Object.assign(new Error('老师不属于当前课程。'), {status:400});
    }
    const guidance = tutorGuidance(teachingGuidance);
    const current = teacher.teachingGuidance || '';
    if (guidance === current) return teacher;
    if (current !== expected) throw Object.assign(new Error('授课指引已有更新，请先重新读取。'), {status:409});
    if (guidance) { teacher.teachingGuidance = guidance; teacher.guidanceAgreementVersion = draft.preferencesVersion; }
    else { delete teacher.teachingGuidance; delete teacher.guidanceAgreementVersion; }
    teacher.updatedAt = now();
    return teacher;
  });
  store.renameCourseTeacher = (courseId, teacherId, {name} = {}) => store.mutate(draft => {
    const course = getCourse(draft, courseId);
    const teacher = getTeacher(draft, teacherId);
    if (teacher.role==='group' || teacher.courseId !== course.id) throw Object.assign(new Error('老师不属于当前课程。'), {status:400});
    teacher.name = tutorName(name);
    course.updatedAt = teacher.updatedAt = now();
    return teacher;
  });
  store.getGroups = courseId => copy(state.groups.filter(g=>!courseId || g.courseId===courseId));
  store.createGroup = (courseId,{name,teacherIds,operationId}={}) => store.mutate(draft=>{
    const course=getCourse(draft,courseId);
    if(typeof name!=='string'||!name.trim()||name.trim().length>80)throw Object.assign(Error('群名应为 1 至 80 字。'),{status:400});
    if(!Array.isArray(teacherIds))throw Object.assign(Error('请选择至少两位不同的本课老师。'),{status:400});
    const members=[...new Set(teacherIds)];
    if(members.length<2||members.some(id=>!draft.teachers.some(t=>t.id===id&&t.courseId===course.id)))throw Object.assign(Error('请选择至少两位不同的本课老师。'),{status:400});
    if(operationId!=null&&(typeof operationId!=='string'||operationId.length>512))throw Object.assign(Error('本次建群编号无效。'),{status:400});
    const key=operationId && 'group:'+courseId+':'+operationId;
    const prior=key && draft.groups.find(g=>g.id===draft.operations[key]?.id);
    if(prior){
      if(prior.name!==name.trim()||JSON.stringify(draft.operations[key].teacherIds ?? prior.teacherIds)!==JSON.stringify(members))throw Object.assign(Error('这次建群请求已经使用过。'),{status:409});
      return prior;
    }
    const group={id:'group-'+randomUUID(),courseId,name:name.trim(),teacherIds:members,role:'group',avatar:'群',title:course.name,createdAt:now()};
    draft.groups.push(group);
    draft.messages[group.id]=[];
    if(key)draft.operations[key]={id:group.id,teacherIds:members};
    return group;
  });
  store.renameCourse = (courseId,value) => store.mutate((draft,stage) => {
    const course=getCourse(draft,courseId);
    const name=managementName(value,100,'课程名称');
    if(draft.courses.some(entry=>entry.id!==course.id&&entry.name===name))
      throw managementError('已有同名课程。',409);
    const filename=agreementPath(course),document=readAgreement(filename);
    const original=document?.bytes.toString('utf8')??'';
    const eol=original.includes('\r\n')?'\r\n':'\n';
    const title=agreementMarker+eol+eol+'# '+course.name+'：课程约定'+eol;
    if(name!==course.name && original.startsWith(title)){
      const markdown=agreementMarker+eol+eol+'# '+name+'：课程约定'+eol+original.slice(title.length);
      stage({filename,markdown,expectedHash:document.hash,hash:createHash('sha256').update(markdown).digest('hex'),changed:true});
    }
    course.name=name;
    course.updatedAt=now();
    for(const group of draft.groups.filter(group=>group.courseId===courseId)){
      group.title=name;
      group.updatedAt=course.updatedAt;
    }
    return course;
  });
  store.updateCourseGroup = (courseId,groupId,input,departed=[]) => store.mutate(draft => {
    const {name,group,teacherIds}=rosterChange(draft,courseId,groupId,input);
    Object.assign(group,{name,teacherIds,updatedAt:now()});
    if(departed.length)group.nativeFormerSessions=[...new Set([...(group.nativeFormerSessions??[]),...departed])];
    if(group.leaderId && !teacherIds.includes(group.leaderId))group.leaderId=teacherIds[0];
    return group;
  });
  store.registerCourseRemoval = (kind,courseId,id,confirmName,native,projectFiles) => store.mutate(draft => {
    const scope=removalSelection(draft,kind,courseId,id,confirmName);
    if(!isPathSegment(courseId))throw managementError('无法确认课程目录。',409);
    const root=scope.course.directoryName;
    const teachingFiles=kind==='course'?[root]:[];
    if(kind==='teacher'){
      teachingFiles.push(path.join(root,'teachers',teacherSegment(id)));
      const boardFile=id=>path.join(root,'boards',(isPathSegment(id+'.json')?id:teacherSegment(id))+'.json');
      teachingFiles.push(boardFile(id));
      if(scope.course.teacherId===id){
        const replacement=draft.teachers.find(teacher=>teacher.courseId===courseId && teacher.id!==id);
        teachingFiles.push(boardFile(replacement.id));
      }
    }
    return removeCourseRecords(draft,scope,kind,{teachingFiles,native,projectFiles});
  });
  store.finishCourseRemoval = key => store.mutate(draft => {
    if(draft.pendingCourseRemovals)delete draft.pendingCourseRemovals[key];
  });
  store.setCourseArchived = (courseId, archived, {operationId}={}) => store.mutate(draft => {
    const course = getCourse(draft, courseId);
    if (typeof archived !== 'boolean') throw Object.assign(new Error('请选择归档或恢复课程。'), { status:400 });
    const key=operationId && `archive:${courseId}:${archived}:${operationId}`;
    const receipt=()=>({courseId,archived:course.archived===true,archiveRevision:course.archiveRevision??0});
    if(key && draft.operations[key])return {...receipt(),replayed:true};
    if ((course.archived === true) !== archived) {
      if(archived){
        const contacts=new Set([...draft.teachers,...draft.groups].filter(item=>item.courseId===courseId).map(item=>item.id));
        if(Object.values(draft.runs).some(run=>activeStatus.has(run.status) && contacts.has(run.teacherId)))
          throw Object.assign(new Error('请等这门课的对话结束或停止本轮后再归档。'),{status:409,code:'TURN_BUSY'});
      }
      course.archived = archived;
      course.archiveRevision = (course.archiveRevision??0)+1;
      course.updatedAt = now();
    }
    if(key)draft.operations[key]={at:now()};
    return receipt();
  });
  store.setTeacherModel = (id, connectionId, selection) => store.mutate(draft => {
    const teacher=getTeacher(draft,id);
    (teacher.modelPreferences ??= {})[connectionId]=copy(selection);
  });
  store.updateTeacher = (id, patch) => store.mutate(async draft => {
    const teacher = getTeacher(draft, id);
    const { id: ignoredId, courseId: ignoredCourse, ...safe } = patch;
    // A real runtime binding supplies the DS Bot session identity. Finish
    // preparing its native file before this binding becomes visible to readers.
    if (teacher.role!=='group' && safe.runtimeBotId) {
      await ensureMemoryMainFiles(dataDir, {botIds:[safe.runtimeBotId]});
    }
    Object.assign(teacher, safe, { updatedAt: now() });
    return teacher;
  });
  function appendMessage(draft,teacherId,message) {
    getTeacher(draft, teacherId);
    const messages = draft.messages[teacherId] ||= [];
    const id = message.id || randomUUID();
    const existing = messages.find(m => m.id === id);
    if (existing) return existing;
    const record = { ...copy(message), id, createdAt: message.createdAt || now() };
    messages.push(record);
    linkExerciseReply(draft,teacherId,record);
    return record;
  }
  store.addMessage = (teacherId,message) => store.mutate(draft=>appendMessage(draft,teacherId,message));
  function learningOriginForBoard(draft,teacher,run,id) {
    const student=draft.messages[teacher.id]?.find(message=>message.id===run?.userMessageId);
    const ref=student?.contextReferences?.find(ref=>ref.type==='learning-record' && ref.id===id && ref.courseId===teacher.courseId);
    if(!ref)throw Object.assign(Error('请由学生在这条消息中引用同课的原答。'),{status:403,code:'EXERCISE_REFERENCE_REQUIRED'});
    const record=publishedLearningRecord(draft,getCourse(draft,teacher.courseId),id);
    if(record?.revision!==ref.revision)
      throw Object.assign(Error('原学习记录已更新，请重新引用这条原答。'),{status:409,code:'EXERCISE_REFERENCE_CHANGED'});
    return {courseId:ref.courseId,recordId:id,revision:ref.revision};
  }
  store.completeContinuation = (run,reply,patch) => store.mutate(draft=>{
    const receipt=draft.runs[run.id];
    if(!receipt?.continuation || receipt.assistantMessageId!==reply.id)throw Error('续答回执与原提交不匹配。');
    appendMessage(draft,run.teacherId,reply);
    Object.assign(receipt,copy(patch),{status:'complete',updatedAt:now()});
  });
  store.settlePrivateTurn = (run,reply,outcome,signal) => store.mutate(draft=>{
    signal.throwIfAborted();
    const current=draft.runs[run.id];
    if(current?.teacherId!==run.teacherId || current.status!=='running' || current.continuation || outcome.status!=='complete')
      throw Error('课堂提交与当前轮次不匹配。');
    if(reply)appendMessage(draft,run.teacherId,reply);
    settleVideoProposal(draft,current,reply);
    Object.assign(current,copy(outcome),{updatedAt:now()});
  });
  store.updateMessage = (teacherId, id, patch) => store.mutate(draft => {
    getTeacher(draft, teacherId);
    const message = draft.messages[teacherId]?.find(m => m.id === id);
    if (!message) throw Object.assign(new Error('消息不存在'), { status: 404 });
    Object.assign(message, copy(patch), { id, updatedAt: now() });
    return message;
  });
  store.saveBoard = (teacherId, board, options = {}) => store.mutate(draft => {
    options.signal?.throwIfAborted();
    const teacher=getTeacher(draft, teacherId);
    const operationKey = options.operationId ? `board:${teacherId}:${options.operationId}` : null;
    const live=draft.boards[teacherId];
    const run=draft.runs[options.runId], target=options.widgetTarget;
    const previous=live;
    if(operationKey && draft.operations[operationKey])return previous;
    const expected = options.expectedVersion ?? board.expectedVersion;
    if (expected != null && previous.version !== expected) throw Object.assign(new Error('黑板已更新，请刷新后继续'), { status: 409, code: 'BOARD_VERSION_CONFLICT', board: copy(previous) });
    if (!Array.isArray(board.pages) || !board.pages.length || board.pages.length > 100 || !board.pages.some(p => p.id === board.currentPageId)) throw Object.assign(new Error('黑板页面数据不完整'), { status: 400 });
    if (JSON.stringify(board).length > 12 * 1024 * 1024) throw Object.assign(new Error('黑板内容过大，请新建页面'), { status: 413 });
    const next = { ...copy(board), version: previous.version + 1, updatedAt: now() };
    delete next.expectedVersion;
    if(options.runId)assertStudentBoardPreserved(live,next);
    protectAnnotatedPages(live,next,Boolean(options.runId));
    const receipt={version:next.version,at:now(),...(options.editReceipt?{editReceipt:{...copy(options.editReceipt),version:next.version}}:{})};
    const origin=options.sourceRecordId===undefined?undefined:learningOriginForBoard(draft,teacher,run,options.sourceRecordId);
    draft.boards[teacherId] = next;
    if (run?.teacherId===teacherId && options.writtenBlocks?.length) {
      const original=draft.runs[turnOrigin(draft,run.id)];
      addBoardRefs(original.writtenBlocks??=[],options.writtenBlocks);
      publishExerciseBoard(draft,teacher,run,next,options.writtenBlocks,origin);
    }
    if (run?.teacherId===teacherId && options.savedSolution) run.savedSolution=true;
    if (run?.teacherId===teacherId && target) {
      const refs=run.widgetTargets ||= [];
      if (!refs.some(r=>r.blockId===target.blockId && r.pageId===target.pageId)) refs.push(target);
    }
    if (operationKey) draft.operations[operationKey] = receipt;
    return next;
  });
  const agreementCourse = (draft, scope, courseId) => {
    if (scope === 'course') return getCourse(draft, courseId);
    if (scope === 'global' && !courseId) return null;
    throw Object.assign(new Error('请选择全局或课程约定'), {status:400});
  };
  const agreementView = (scope, course) => {
    const document = readDocument(course);
    return {scope, ...(course && {courseId:course.id}), markdown:document?.markdown ?? '', hash:document?.hash ?? null};
  };
  store.readAgreementFile = (scope, courseId) => agreementView(scope, agreementCourse(state, scope, courseId));
  const saveAgreement = async (draft, stage, course, {scope, markdown, expectedHash, advisorRequestId}) => {
    const current = agreementView(scope, course);
    if (!current.hash || current.hash !== expectedHash) throw agreementConflict();
    if (typeof markdown === 'string' && !markdown.startsWith(agreementMarker + '\n') && !markdown.startsWith(agreementMarker + '\r\n')) markdown = agreementMarker + '\n\n' + markdown;
    validateAgreement(scope, markdown);
    const teachers = course ? courseMembers(draft, course.id) : draft.teachers;
    const hash = createHash('sha256').update(markdown).digest('hex');
    const changed = hash !== current.hash;
    stage({filename:agreementPath(course), markdown, hash, expectedHash, changed});
    if (changed) {
      draft.preferencesVersion++;
      for (const teacher of teachers) teacher.preferencesVersion = draft.preferencesVersion;
      if (course) course.updatedAt = now();
    }
    if (advisorRequestId) draft.runs[advisorRequestId].advisorDocument = 'AGENTS.md';
    return {...current, markdown, hash, agreement:markdown, version:draft.preferencesVersion, affectedTeacherIds:teachers.map(t => t.id)};
  };
  store.saveAgreementFile = ({scope, courseId, markdown, expectedHash}, {advisorRequestId} = {}) =>
    store.mutate((draft, stage) => saveAgreement(draft, stage, agreementCourse(draft, scope, courseId),
      {scope, markdown, expectedHash, advisorRequestId}));

  store.updatePreferences = ({scope = 'global', courseId, markdown, expectedMarkdown}, {advisorRequestId} = {}) =>
    store.mutate((draft, stage) => {
      const course = agreementCourse(draft, scope, courseId);
      const current = agreementView(scope, course);
      if (expectedMarkdown !== undefined && expectedMarkdown !== current.markdown) throw agreementConflict();
      if (typeof markdown !== 'string' || !markdown.trim()) throw Object.assign(new Error('约定格式不正确'), {status:400});
      if (!markdown.includes(agreementMarker) && missingAgreementHeading(scope, markdown))
        markdown = agreementSkeleton(scope, course?.name, markdown.trim());
      return saveAgreement(draft, stage, course, {scope, markdown, expectedHash:current.hash, advisorRequestId});
    });
  store.updateCourseProgress = ({courseId,markdown,expectedMarkdown},agent) => store.mutate(draft=>{
    if(typeof markdown!=='string')throw Object.assign(Error('请填写下次从哪里继续。'),{status:400});
    const course=getCourse(draft,courseId);
    const view=progressView(draft,course,agent?.teacherId);
    const current=view.progress?.markdown ?? '';
    if(current===markdown)return agent?view:view.progress;
    if(agent && (current || view.version[0]) && !isDeepStrictEqual(agent.observed,view.version))
      throw Object.assign(Error('请用 course_progress 重新读取当前起点，再合并学生这次的更正。'),{status:409,code:'PROGRESS_CONFLICT'});
    if(expectedMarkdown!==undefined && current!==expectedMarkdown)
      throw Object.assign(Error('下次起点已更新，请复制当前草稿，再重新打开核对。'),{status:409,code:'PROGRESS_CONFLICT'});
    course.updatedAt=now();
    (draft.learningRecords[courseId] ||= []).push(positionEntry(markdown,course.updatedAt,randomUUID()));
    const result=progressView(draft,course,agent?.teacherId);
    return agent?result:result.progress;
  });
  store.getPlan = () => copy(state.plan);
  const showcasePlanRow=(draft,item)=>item.showcaseOnly===true ||
    Boolean(draft.operations?.['plan:showcase-semester-plan-1'] && /^showcase-(?:finals|winter)(?:-|$)/.test(item.id));
  const modelPlan = draft => ({...draft.plan,items:draft.plan.items.filter(item=>!showcasePlanRow(draft,item))});
  store.getModelPlan = () => copy(modelPlan(state));
  store.hasShowcasePlan = () => state.plan.items.some(item=>showcasePlanRow(state,item));
  store.updatePlan = ({operationId,...patch},{advisorRequestId,studentMessageId,withReceipt=false,...options}={}) => store.mutate(draft=>{
    if(options.model){
      const hidden=new Set(draft.plan.items.filter(item=>showcasePlanRow(draft,item)).map(item=>item.id));
      const targets=[...(patch.removeIds??[]),...(patch.items??[]).flatMap(item=>[item?.id,item?.parentId]),
        patch.move?.id,patch.move?.beforeId,patch.move?.parentId];
      if(targets.some(id=>hidden.has(id)))throw managementError('这条展示安排不在老师可操作的清单中。',409);
    }
    const student=studentMessageId && draft.messages.advisor.find(message=>message.id===studentMessageId && message.role==='user' && !message.source);
    const selected=student?.contextReferences?.filter(ref=>ref.type==='plan-basis');
    if(selected?.length===1 && Array.isArray(patch.items)){
      const [ref]=selected;
      const matching=patch.items.filter(item=>(item.courseId!==undefined?item.courseId:draft.plan.items.find(row=>row.id===item.id)?.courseId)===ref.courseId &&
        (!student.planReference || item.id===student.planReference.id));
      if(matching.length===1){
        const record=publishedLearningRecord(draft,getCourse(draft,ref.courseId),ref.id);
        if(record?.revision!==ref.revision)throw Object.assign(Error('所选的安排依据已更新，请学生重新选择。'),{status:409});
        const basis={courseId:ref.courseId,recordId:record.id,revision:record.revision};
        patch.items=patch.items.map(item=>item===matching[0]?{...item,learningBasis:basis}:item);
      }
    }
    const before=draft.plan;
    const id=options.operationId??operationId;
    const plan=revisePlan(draft, patch, {...options,operationId:id});
    const operation=id && draft.operations?.['plan:'+id];
    const previous=new Map(before.items.map(row=>[row.id,row]));
    const changedItemIds=operation?.changedItemIds ?? plan.items.filter(row=>!isDeepStrictEqual(row,previous.get(row.id))).map(row=>row.id);
    const changed=operation?.changed ?? plan!==before;
    if (operation) Object.assign(operation,{changed,changedItemIds});
    if (advisorRequestId && changed) draft.runs[advisorRequestId].advisorDocument=planResource;
    const visible=options.model ? modelPlan(draft) : plan;
    return withReceipt?{plan:visible,changed,changedItemIds}:visible;
  });
  store.updatePlanTask = operation => store.mutate(draft => reviseTask(draft, operation));
  store.addLearningRecord = (courseId, record, {correctsRevision,runId,signal} = {}) => store.mutate(draft => {
    signal?.throwIfAborted();
    if(runId && (draft.runs[runId]?.status!=='running' || draft.runs[runId]?.teacherId!==record.teacherId ||
        draft.runs[runId]?.continuation || turnOrigin(draft,runId)!==record.originRunId))
      throw Error('这次课堂已结束，无法提交学习记录。');
    const course = getCourse(draft, courseId);
    if (record.teacherId && getTeacher(draft, record.teacherId).courseId !== courseId) throw Object.assign(new Error('学习记录的来源老师不属于这门课。'), {status:400});
    if (record.messageId && record.teacherId) {
      const message=draft.messages[record.teacherId]?.find(item=>item.id===record.messageId);
      const exercise=exerciseSources(draft,courseId,record.teacherId,message);
      if(exercise)record={...record,exercise:{...message.exercise,courseId}};
    }
    const records = draft.learningRecords[courseId] ||= [];
    const existing = record.id && records.find(r => r.id === record.id);
    if (correctsRevision !== undefined) {
      if (!pendingLearningRecord(draft,existing) ||
          !record.originRunId || learningOrigin(existing)!==record.originRunId ||
          existing.teacherId !== record.teacherId || existing.messageId !== record.messageId)
        throw Object.assign(new Error('只能订正本轮同一条学生原答的学习记录。'), {status:409});
      const replacement = {...copy(record), id:existing.id, createdAt:existing.createdAt};
      if (learningRevision(replacement) === learningRevision(existing)) return publicLearningRecord(existing,draft);
      if (learningRevision(existing) !== correctsRevision)
        throw Object.assign(new Error('学习记录已更新，请重新读取本轮记录后订正。'), {status:409});
      records[records.indexOf(existing)] = replacement;
      return publicLearningRecord(replacement,draft);
    }
    if (existing) return publicLearningRecord(existing,draft);
    const item = { ...copy(record), id: record.id || randomUUID(), createdAt: record.createdAt || now() };
    if (item.messageId) item.teacherId ||= course.teacherId;
    records.push(item);
    return publicLearningRecord(item,draft);
  });
  store.saveTurnWithMessage = (run,message,{expectedBoardVersion,submittedBoard}={}) => store.mutate(draft=>{
    const teacher=getTeacher(draft,run.teacherId);
    if(teacher.courseId && getCourse(draft,teacher.courseId).archived)
      throw Object.assign(new Error('课程已归档。恢复课程后可以继续。'),{status:409,code:'COURSE_ARCHIVED'});
    if (expectedBoardVersion!=null && draft.boards[run.teacherId]?.version!==expectedBoardVersion) {
      resolveBoardReferences(teacher,draft.boards[run.teacherId],message);
      throw Object.assign(Error('黑板在另一处更新了，请核对后重新发送。'),{status:409,code:'BOARD_VERSION_CONFLICT'});
    }
    const messages=draft.messages[run.teacherId];
    if (!messages.some(m=>m.id===message.id)){
      const pageId=submittedBoard?.currentPageId ?? draft.boards[run.teacherId]?.currentPageId;
      freezeExercise(draft,run.teacherId,message,pageId);
      messages.push({...copy(message),createdAt:message.createdAt||now()});
    }
    draft.runs[run.id]=copy(run);
  });
  store.saveRun = run => store.mutate(draft => {
    if (!run.id || !run.teacherId) throw Object.assign(new Error('运行记录缺少标识'), { status: 400 });
    getTeacher(draft, run.teacherId);
    draft.runs[run.id] = { createdAt: now(), ...draft.runs[run.id], ...copy(run), updatedAt: now() };
    return draft.runs[run.id];
  });
  store.updateRun = (id, patch) => store.mutate(draft => {
    if (!draft.runs[id]) throw Object.assign(new Error('运行记录不存在'), { status: 404 });
    Object.assign(draft.runs[id], copy(patch), { id, updatedAt: now() });
    return draft.runs[id];
  });
  store.getAgentAccess = () => state.config.agentAccess;
  store.hasClassroomHistory = () => state.courses.length > 0 || state.plan.items.length > 0 ||
    Object.values(state.messages).some(messages=>messages.length>0);
  store.hasModelRun = () => Object.values(state.runs).some(run => run.modelSelection?.connectionId);
  store.latestConnectionInference = (revision, model) => {
    if (!revision) return;
    let latest;
    for (const run of Object.values(state.runs)) {
      if ((run.inference?.targetRevision ?? run.inference?.revision) !== revision || run.modelSelection?.model !== model) continue;
      const observed = run.inference.observedAt ?? run.finishedAt;
      const lastObserved = latest?.inference.observedAt ?? latest?.finishedAt;
      if (!latest || observed > lastObserved || observed === lastObserved && run.finishedAt >= latest.finishedAt) latest = run;
    }
    return latest?.inference.status;
  };
  store.updateConfig = patch => store.mutate(draft => {
    for (const [key, value] of Object.entries(patch)) if (safeConfig.has(key)) draft.config[key] = copy(value);
    return draft.config;
  });
  store.setSession = (teacherId, session) => store.mutate(draft => {
    const teacher = getTeacher(draft, teacherId);
    const segments = draft.sessions[teacherId] ||= [];
    const id = session.id || session.sessionId || session.upstreamSessionId || randomUUID();
    const existing = segments.find(s => s.id === id);
    const record = { ...copy(session), id, updatedAt: now() };
    if (existing) Object.assign(existing, record); else segments.push({ createdAt: now(), ...record });
    teacher.upstreamSessionId = id;
    teacher.updatedAt = now();
    return record;
  });
  store.getSessions = teacherId => copy(state.sessions[teacherId] || []);
  const findUploadBatch = (draft, id) => {
    const batch = typeof id==='string' && uploadId.test(id) && draft.materialImportBatches?.[id];
    if (!batch) throw uploadError('找不到这次导入。请从导入记录重新打开。',404,'UPLOAD_BATCH_NOT_FOUND');
    return batch;
  };
  const findUploadItem = (draft,{batchId,itemId}) => {
    const batch = findUploadBatch(draft,batchId);
    const item = batch.items.find(item=>item.id===itemId);
    if (!item) throw uploadError('这份文件不在本次导入清单里。',404,'UPLOAD_ITEM_NOT_FOUND');
    return {batch,item};
  };
  async function assertUploadTarget(draft, target) {
    const {courseId,teacherId,folder,attach,contact} = target;
    const course = courseId && draft.courses.find(course=>course.id===courseId);
    const teacher = [...draft.teachers,...draft.groups].find(item=>item.id===teacherId);
    if (courseId && (!course || course.archived) || !teacher || (teacher.courseId ?? null)!==courseId) {
      throw uploadError('原导入位置暂时不可用。恢复后可继续这次导入。',403,'UPLOAD_TARGET_UNAVAILABLE');
    }
    if(attach && contact!==teacherId)throw uploadError('原对话暂时不可用。',403,'UPLOAD_TARGET_UNAVAILABLE');
    if (folder) {
      const directory = course || advisorDirectory(draft.advisorLibrary,draft.advisorFiles,advisorDir);
      if (!(await directoryState(directory)).folders.has(folder))
        throw uploadError('原导入文件夹已移动或移除。恢复后可继续。',403,'UPLOAD_TARGET_UNAVAILABLE');
    }
  }
  store.beginMaterialUpload = input => store.mutate(async draft => {
    const {id,workspaceId,courseId,teacherId,folder,attach,contact,items} = input;
    const streaming=input.streaming===true;
    if (workspaceId!==draft.workspaceId) throw uploadError('学习空间已切换，请回到原空间继续。',409,'WORKSPACE_CHANGED');
    if (typeof id!=='string' || !uploadId.test(id) || (courseId!==null && typeof courseId!=='string') ||
      typeof teacherId!=='string' || typeof attach!=='boolean' || !Array.isArray(items) || !items.length ||
      attach && typeof contact!=='string')
      throw uploadError('这次导入的清单不完整，请重新选择文件。',400,'INVALID_UPLOAD_BATCH');
    const target = {courseId,teacherId,attach,...(attach && {contact}),...(folder!==undefined && {folder:normalizeDirectory(folder)})};
    const ids = new Set();
    const files = items.map(entry => {
      const {id,name,size,sha256,directory} = entry ?? {};
      if (typeof id!=='string' || !uploadId.test(id) || ids.has(id) || typeof name!=='string' || !name.length || name.length>512 ||
        !Number.isSafeInteger(size) || size<0 || directory!==undefined && (directory!==true || !streaming) ||
        sha256!==null && (typeof sha256!=='string' || !uploadDigest.test(sha256)))
        throw uploadError('这次导入的文件清单无效。',400,'INVALID_UPLOAD_BATCH');
      ids.add(id);
      const oversize=size>maxMaterialBytes;
      const reason = directory ? '' : !size ? '文件为空' : oversize&&(!streaming||isMaterialImage(name)) ? '文件超过 50 MB'
        : !sha256&&(!streaming||!oversize) ? '无法读取该文件' : '';
      return {id,name,size,sha256,...(directory && {directory}),status:reason?'skipped':'waiting',...(reason && {reason})};
    });
    const signature = createHash('sha256').update(JSON.stringify(streaming?[target,files,true]:[target,files])).digest('hex');
    const batches = draft.materialImportBatches ||= {};
    if (batches[id]) {
      if (batches[id].signature!==signature) throw uploadError('同一批导入必须使用原清单和原位置。',409,'UPLOAD_BATCH_CHANGED');
      return batches[id];
    }
    await assertUploadTarget(draft,target);
    const batch = {id,workspaceId,target,items:files,signature,createdAt:now(),...(streaming&&{streaming:true})};
    batches[id] = batch;
    return batch;
  });
  const batchView = ({signature,...batch}) => {
    const view=copy(batch);
    if(!batch.target.attach)return view;
    const sent=new Set((state.messages[batch.target.contact]??[])
      .filter(message=>message.role==='user'&&message.createdAt>=batch.createdAt)
      .flatMap(message=>(message.attachments??[]).map(file=>file.id)));
    for(const item of view.items)if(sent.has(item.receipt?.id))item.sent=true;
    return view;
  };
  store.getMaterialUploadBatch = id => batchView(findUploadBatch(state,id));
  store.listMaterialUploadBatches = () => Object.values(state.materialImportBatches ?? {}).reverse().map(batchView);
  const checkedUpload = (draft, upload, beforeBody=false) => {
    const {batch,item} = findUploadItem(draft,upload);
    const unbound=batch.streaming && upload.streaming && item.sha256===null;
    const wrongSize=(!beforeBody || upload.size!==undefined) && item.size!==upload.size;
    if (item.name!==upload.name || Boolean(item.directory)!==Boolean(upload.directory) || wrongSize ||
        !beforeBody && !unbound && item.sha256!==upload.sha256 || item.status==='skipped')
      throw uploadError('文件内容和这次导入清单不一致。请重选原文件。',409,'UPLOAD_CONTENT_CHANGED');
    return {batch,item};
  };
  store.prepareMaterialUpload = async upload => {
    const {batch,item}=checkedUpload(state,upload,true);
    if (!item.receipt) await assertUploadTarget(state,batch.target);
    return copy({target:batch.target,size:item.size});
  };
  store.checkMaterialUpload = async upload => {
    const {batch,item} = checkedUpload(state,upload);
    if (!item.receipt) await assertUploadTarget(state,batch.target);
    return copy({target:batch.target,receipt:item.receipt});
  };
  store.noteMaterialUploadFailure = (upload, reason) => store.mutate(draft => {
    const {item} = checkedUpload(draft,upload);
    if (!item.receipt) Object.assign(item,{status:'failed',reason});
  });
  const addMaterial = (courseId, material, persistFiles, upload, rollbackFiles) => store.mutate(async draft => {
    const task = upload && checkedUpload(draft,upload);
    if (task && (courseId!==task.batch.target.courseId || material.sha256!==upload.sha256))
      throw uploadError('这次导入的位置或文件已变更。',409,'UPLOAD_BATCH_CHANGED');
    if (task?.item.receipt) return task.item.receipt;
    if (task) await assertUploadTarget(draft,task.batch.target);
    if(!courseId && draft.advisorFiles.some(file=>file.locationCourseId && file.id===material.id))
      material={...material,id:'material-'+randomUUID()};
    const course = courseId ? getCourse(draft, courseId) : null;
    const finish = (record,flags) => {
      const result={...record,...flags};
      if (!task) return result;
      const {id,name,mime,url,sha256,pages,duplicate,restored}=result;
      const receipt={id,name,mime,url,sha256,pages,courseId,duplicate:!!duplicate,restored:!!restored,
        extraction:materialExtraction(record)};
      Object.assign(task.item,{status:duplicate?'duplicate':'stored',receipt});
      task.item.sha256=sha256;
      delete task.item.reason;
      return receipt;
    };
    const materials = course ? course.materials : draft.advisorFiles;
    const managedAdvisor=!course&&typeof material.indexSection==='string';
    const library=()=>advisorDirectory(draft.advisorLibrary,materials,advisorDir);
    const placeAdvisor=async item=>{
      if(typeof item.indexSection==='string')return;
      await assertDirectoryPlacement(library(),material.indexSection,item.name);
      item.indexSection=material.indexSection;
      (draft.advisorLibrary ||= {}).updatedAt=now();
    };
    const matches=m=>m.source!=='directory' && m.sha256===material.sha256 &&
      (material.source!=='work-directory' || m.id===material.id);
    const existing = materials.find(m => (course || !m.locationCourseId) && matches(m));
    if (existing) {
      if(managedAdvisor)await placeAdvisor(existing);
      if(material.directUpload)existing.directUpload=true;
      return finish(existing,{duplicate:true});
    }
    // File extraction can finish after another request has archived and removed the same bytes.
    const removed = draft.materialTrash?.[courseId || 'advisor']?.find(matches);
    if (removed) {
      if (material.source === 'scan') return { ...removed, removed: true };
      if(course||typeof removed.indexSection==='string'){
        await applyDirectoryAction(draft,dataDir,courseId||'advisor',{action:'restoreFile',id:removed.id});
        const restored=materials.find(file=>file.id===removed.id);
        if(material.directUpload)restored.directUpload=true;
        return finish(restored,{restored:true});
      }
      const restored=changeMaterial(draft,dataDir,{courseId,materialId:removed.id,action:'restore'});
      if(managedAdvisor)await placeAdvisor(restored);
      if(material.directUpload)restored.directUpload=true;
      return finish(restored,{restored:true});
    }
    if(typeof material.indexSection==='string'){
      await assertDirectoryPlacement(course||library(),material.indexSection,material.name);
      if(managedAdvisor)(draft.advisorLibrary ||= {}).updatedAt=now();
    }
    if(persistFiles)await persistFiles();
    if (course) course.updatedAt = now();
    materials.push(material);
    return finish(material);
  },rollbackFiles);
  store.addMaterial = addMaterial;
  store.addAdvisorFile = material => addMaterial(null, material);
  store.uploadMaterial = options => import('./materials.mjs').then(m => m.uploadMaterial(store, options));
  store.uploadMaterialStream = (options,stream,signal) => import('./materials.mjs').then(m => m.uploadMaterialStream(store,options,stream,signal));
  store.scanMaterials = (options,settings) => import('./materials.mjs').then(m => m.scanMaterials(store,options,settings));
  store.routeMaterial = (options,settings) => import('./materials.mjs').then(m => m.routeMaterial(store,options,settings));
  return store;
}
