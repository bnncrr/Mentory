import fs from 'node:fs/promises';
import path from 'node:path';
import {courseOnlyAgentAccess, defaultAgentAccess, fullAgentAccess} from '../server/agent-access.mjs';

const arg = name => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
const workspace = arg('--workspace');
const profile = arg('--profile');
const json = process.argv.includes('--json');
const expected = arg('--expected-counts');
const allowConfigured = process.argv.includes('--allow-configured');
if (!workspace || !['clean','demo'].includes(profile)) {
  console.error('用法：node scripts/verify-workspace.mjs --workspace <数据目录> --profile clean|demo [--allow-configured] [--json]');
  process.exit(2);
}
const dataDir = path.resolve(workspace);
const findings = [];
const pass = (label, detail) => findings.push({label, ok:true, detail:detail??''});
const fail = (label, detail) => findings.push({label, ok:false, detail:detail??''});
const empty = (label, count) => count === 0 ? pass(label) : fail(label, String(count));
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const size = value => value == null || value === '' || value === false ? 0
  : typeof value === 'object' ? Object.keys(value).length : 1;
const values = value => Object.values(value ?? {});
const collectionSize = collection => values(collection).reduce((sum, items) =>
  sum + (Array.isArray(items) ? items.length : 1), 0);
const fieldSize = (value, keys) => keys.reduce((sum, key) => sum + size(value?.[key]), 0);
const absent = error => { if (error.code !== 'ENOENT') throw error; };

// Count files without following links into other workspaces or source folders.
async function managedFiles(filename, ignored = []) {
  const stat = await fs.lstat(filename).catch(absent);
  if (!stat) return 0;
  if (!stat.isDirectory()) return 1;
  const entries = await fs.readdir(filename, {withFileTypes:true});
  let count = 0;
  for (const entry of entries) {
    if (entry.isFile() && ignored.includes(entry.name)) continue;
    count += entry.isDirectory() ? await managedFiles(path.join(filename,entry.name)) : 1;
  }
  return count;
}
async function diskEmpty(label, paths) {
  try {
    const counts = await Promise.all(paths.map(([name, ignored]) => managedFiles(path.join(dataDir,name), ignored)));
    empty(label, counts.reduce((sum, count) => sum + count, 0));
  } catch {
    fail(label, '无法核对受管目录');
  }
}

const boardFields = ['blocks','ink','notes','problem','question','text','widgets','submissions'];
const blankPageTitles = new Set(['', '学习安排', '一起从这里开始', '第一块黑板']);
function boardSize(board) {
  if (!object(board) || !Array.isArray(board.pages)) return 1;
  return fieldSize(board,boardFields) + board.pages.reduce((sum, page) =>
    sum + (object(page) ? fieldSize(page,boardFields) + Number(!blankPageTitles.has(page.title ?? '')) : 1), 0);
}
async function clean(state) {
  empty('clean 课程为空', state.courses.length);
  empty('clean 资料为空', state.courses.reduce((sum, course) =>
    sum + fieldSize(course,['materials','materialHistory','collections','collectionHistory']), 0) + collectionSize(state.materialTrash));
  empty('clean 班主任文件为空', state.advisorFiles.length);
  empty('clean 无导入批次', size(state.materialImportBatches));
  empty('clean 持久消息为空', collectionSize(state.messages));
  empty('clean 轮次为空', size(state.runs));
  empty('clean 会话为空', collectionSize(state.sessions) + state.teachers.filter(teacher => teacher?.upstreamSessionId).length);
  empty('clean 黑板为空', values(state.boards).reduce((sum, board) => sum + boardSize(board), 0) +
    values(state.lessonBoards).reduce((sum, entry) => sum + boardSize(entry?.board), 0));
  // Leftover records also make a current snapshot unsuitable as a clean workspace.
  empty('clean 课时及作答为空', state.lessonStage == null || object(state.lessonStage)
    ? fieldSize(state.lessonStage,['lessons','stages','versions','attempts','jobs','batches','work']) : 1);
  empty('clean 独立视频为空', state.videoClassrooms == null || object(state.videoClassrooms)
    ? fieldSize(state.videoClassrooms,['rooms','jobs','work']) : 1);
  empty('clean 群为空', state.groups.length);
  empty('clean 学习安排为空', fieldSize(state.plan,['items','tasks','notes','availableTime','reason','rationale',
    'longTerm','midTerm','mediumTerm','nearTerm','shortTerm']));
  empty('clean 学习记录为空', collectionSize(state.learningRecords));
  empty('clean 无题目发布记录', size(state.exercises));
  const advisor = state.teachers.length === 1 && state.teachers[0]?.role === 'advisor' && state.teachers[0]?.id === 'advisor'
    ? state.teachers[0] : null;
  advisor ? pass('clean 只有班主任') : fail('clean 只有班主任', String(state.teachers.length));
  const onboarding = advisor?.onboarding;
  if (advisor && (onboarding?.status??'pending') === 'pending' && !fieldSize(onboarding,['startedAt','completedAt','startedFromMessageId',
    'evidenceMessageIds','answers','receipt'])) pass('clean 尚未开始首次对话');
  else fail('clean 尚未开始首次对话');
  [defaultAgentAccess,'workspace-write'].includes(state.config.agentAccess) ? pass('clean 权限') : fail('clean 权限');

  try {
    const advisorDirectory = await fs.lstat(path.join(dataDir,'headteacher')).catch(absent);
    if (advisorDirectory && !advisorDirectory.isDirectory()) fail('clean 无受管资料文件', '非正常班主任目录');
    else await diskEmpty('clean 无受管资料文件', [['headteacher/originals'], ['headteacher/extracted'], ['.classroom-work']]);
  } catch {
    fail('clean 无受管资料文件', '无法核对班主任目录');
  }
  await diskEmpty('clean 无持久提交文件', [['submissions']]);
  // Check the parent before visiting sessions so an intermediate symlink cannot escape.
  try {
    const harness = await fs.lstat(path.join(dataDir,'harness')).catch(absent);
    if (harness && !harness.isDirectory()) fail('clean 无原生会话文件');
    else await diskEmpty('clean 无原生会话文件', [['harness/sessions']]);
  } catch {
    fail('clean 无原生会话文件', '无法核对受管目录');
  }
  await diskEmpty('clean 无旧学习安排文件', [['PLAN.md'], ['.PLAN.md.migrating'], ['plan-archive']]);
  if (!allowConfigured) {
    const fields = ['configured','credentialFile','activeConnectionId','modelConnections','model','baseUrl',
      'classroomDestination','pendingConnectionConsent','pendingConnectionReason'];
    empty('clean 无保存的模型连接', fieldSize(state.config,fields));
    try {
      const keys = await fs.lstat(path.join(dataDir,'.model-keys')).catch(absent);
      empty('clean 无个人模型密钥', Number(Boolean(keys)));
    } catch {
      fail('clean 无个人模型密钥', '无法核对凭据目录');
    }
  }
}

let state;
try {
  state = JSON.parse(await fs.readFile(path.join(dataDir,'state.json'),'utf8'));
  const valid = object(state) && uuid.test(state.workspaceId) && Array.isArray(state.courses) &&
    Array.isArray(state.teachers) && Array.isArray(state.groups) && object(state.config);
  const cleanShape = profile !== 'clean' || valid && Array.isArray(state.advisorFiles) &&
    object(state.plan) && ['messages','boards','runs','sessions','learningRecords'].every(key => object(state[key])) &&
    (state.lessonBoards === undefined || object(state.lessonBoards));
  if (!valid || !cleanShape) {
    fail('state.json', '学习状态结构无效');
    state = null;
  }
} catch (error) {
  fail('state.json', error.code === 'ENOENT' ? '文件不存在' : '文件无法读取或解析');
  state = null;
}
const courses = state?.courses || [];
const materials = courses.reduce((sum, course) => sum + (course?.materials?.length || 0), 0);
const teachers = state?.teachers || [];
const groups = state?.groups || [];
const running = Object.values(state?.runs || {}).filter(run => ['queued','capturing','running','generating'].includes(run?.status));
const access = state?.config?.agentAccess;
if (state) {
  pass('state.json', dataDir);
  pass('课程/资料/群/老师', `课程 ${courses.length}、资料 ${materials}、群 ${groups.length}、老师 ${teachers.length}`);
  if (profile === 'clean') {
    await clean(state);
  } else {
    courses.length > 0 ? pass('demo 有课程') : fail('demo 有课程');
    empty('demo 无 running', running.length);
    ['workspace-write',fullAgentAccess,courseOnlyAgentAccess].includes(access)
      ? pass('demo 权限可见', access)
      : fail('demo 权限可见');
    if (expected) {
      const counts = expected.split(',').map(Number);
      const actual = courses.map(course => course?.materials?.length || 0);
      JSON.stringify(actual) === JSON.stringify(counts)
        ? pass('demo 资料计数', actual.join(','))
        : fail('demo 资料计数', `实际 ${actual.join(',')}，预期 ${counts.join(',')}`);
    }
  }
}
if (json) console.log(JSON.stringify({ok:!findings.some(item=>!item.ok), workspace:dataDir, workspaceId:state?.workspaceId, profile, findings}, null, 2));
else for (const item of findings) console.log(`${item.ok?'✓':'✗'} ${item.label}${item.detail?'：'+item.detail:''}`);
if (findings.some(item=>!item.ok)) process.exitCode = 1;
