import fs from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = path.join(root, 'dist');
const manifest = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
// 未发布：产物不用版本号，用提交短哈希标识
let revision = 'dev';
try {
  revision = (await promisify(execFile)('git', ['rev-parse', '--short', 'HEAD'], {cwd: root})).stdout.trim() || 'dev';
} catch {}
const outIndex = process.argv.indexOf('--out');
const outputRoot = outIndex >= 0 && process.argv[outIndex+1] ? path.resolve(process.argv[outIndex+1]) : dist;
const output = path.join(outputRoot, `Mentory-student-${revision}.tar.gz`);

const standaloneDir='public/vendor/openmaic-standalone';
const standaloneHashes=new Map();
const standaloneChecksums=await fs.readFile(path.join(root,standaloneDir,'SHA256SUMS'),'utf8');
for(const line of standaloneChecksums.trim().split('\n')){
  const entry=/^([a-f0-9]{64})  (player(?:-charts)?\.min\.js|player\.min\.css|katex-fonts-linked\.css|primer\.wav|fonts\/KaTeX_[\w-]+\.woff2)$/.exec(line);
  if(!entry || standaloneHashes.has(standaloneDir+'/'+entry[2]))throw Error('OpenMAIC standalone 发行清单无效。');
  standaloneHashes.set(standaloneDir+'/'+entry[2],entry[1]);
}

const stageDir='public/vendor/openmaic-stage';
const stageChecksums=await fs.readFile(path.join(root,stageDir,'SHA256SUMS'),'utf8');
for(const line of stageChecksums.trim().split('\n')){
  const entry=/^([a-f0-9]{64})  (LICENSE|stage-theme\.css|stage\.(?:css|js)(?:\.LEGAL\.txt)?)$/.exec(line);
  if(!entry || standaloneHashes.has(stageDir+'/'+entry[2]))throw Error('OpenMAIC Stage 发行清单无效。');
  standaloneHashes.set(stageDir+'/'+entry[2],entry[1]);
}

const directorDir='server/vendor/openmaic-director';
const directorChecksums=await fs.readFile(path.join(root,directorDir,'SHA256SUMS'),'utf8');
for(const line of directorChecksums.trim().split('\n')){
  const entry=/^([a-f0-9]{64})  (LICENSE|director\.cjs(?:\.LEGAL\.txt)?)$/.exec(line);
  if(!entry || standaloneHashes.has(directorDir+'/'+entry[2]))throw Error('OpenMAIC Director 发行清单无效。');
  standaloneHashes.set(directorDir+'/'+entry[2],entry[1]);
}

// Only these shipped files can enter the archive. In particular, never walk the
// project tree: a developer's directories may contain real lessons and keys.
const groups = {
  '': ['LICENSE', 'package-lock.json', '.env.example'],
  docs: ['AI-INSTALL.md', 'THIRD_PARTY_NOTICES.md'],
  '.runtime': ['package.json', 'package-lock.json', 'office/cli.mjs', 'office/dependencies.mjs', 'office/requirements.txt','export-audio/requirements.in','export-audio/requirements.txt',
    'openmaic/LICENSE', 'openmaic/package.json', 'openmaic/cordis.patch.yml', 'openmaic/dsh.plugin.json',
    'openmaic/lib/index.js', 'openmaic/lib/index.d.ts', 'openmaic/lib/client.js',
    'openmaic/assets/openmaic-render.md', 'openmaic/assets/openmaic-slide.md', 'openmaic/assets/openmaic-teach.md', 'openmaic/assets/openmaic-widget.md',
    'openmaic/assets/slide-template/system.md', 'openmaic/assets/slide-template/user.md',
    'openmaic/assets/widget-templates/code.md', 'openmaic/assets/widget-templates/game.md', 'openmaic/assets/widget-templates/simulation.md'],
  '.tools': ['package.json', 'package-lock.json'],
  scripts: ['install.sh', 'mentory', 'cli.mjs', 'setup.sh', 'setup-office.sh', 'start.sh', 'install.mjs', 'install-models.mjs', 'install-native.mjs', 'install-verify.mjs', 'launch.mjs', 'doctor.mjs', 'open.mjs', 'service-health.mjs', 'service-control.mjs', 'download-classroom-model.sh', 'install-service.sh', 'install-service.mjs', 'uninstall-service.sh', 'uninstall-service.mjs', 'use-workspace.mjs', 'workspace-data.mjs', 'workspace-relocation.mjs'],
  'server/assets': [
    'openmaic-skills/classroom/classroom-explanation/SKILL.md',
    'openmaic-skills/agent-runtime/pro-editing/outline-constraints.json',
    'openmaic-skills/agent-runtime/pro-editing/SKILL.md',
    'openmaic-skills/agent-runtime/fact-check/SKILL.md',
    'openmaic-skills/agent-runtime/social-emotional-learning/SKILL.md',
    'openmaic-skills/agent-runtime/page-clone/SKILL.md',
    'openmaic-skills/agent-runtime/pptx-import/outline-constraints.json',
    'openmaic-skills/agent-runtime/pptx-import/SKILL.md',
    'openmaic-skills/agent-runtime/stage-dsl/SKILL.md',
    'openmaic-skills/agent-runtime/stage-dsl/references/widget.md',
    'openmaic-skills/agent-runtime/stage-dsl/references/actions.md',
    'openmaic-skills/agent-runtime/stage-dsl/references/pbl.md',
    'openmaic-skills/agent-runtime/stage-dsl/references/quiz.md',
    'openmaic-skills/agent-runtime/feynman-learning/SKILL.md',
    'openmaic-skills/agent-runtime/lecture-style/outline-constraints.json',
    'openmaic-skills/agent-runtime/lecture-style/SKILL.md',
    'openmaic-skills/agent-runtime/deep-interactive/outline-constraints.json',
    'openmaic-skills/agent-runtime/deep-interactive/SKILL.md',
    'openmaic-skills/agent-runtime/workshop-style/outline-constraints.json',
    'openmaic-skills/agent-runtime/workshop-style/SKILL.md',
    'openmaic-skills/agent-runtime/slide-craft/SKILL.md',
    'openmaic-skills/agent-runtime/build-personal-skill/SKILL.md',
    'openmaic-skills/agent-runtime/zone-of-proximal-development/SKILL.md',
    'openmaic-skills/agent-runtime/zone-of-proximal-development/references/exercise-lesson.md',
    'openmaic-skills/agent-runtime/zone-of-proximal-development/references/theory.md',
    'openmaic-skills/agent-runtime/teacher-style-clone/outline-constraints.json',
    'openmaic-skills/agent-runtime/teacher-style-clone/SKILL.md',
    'openmaic-skills/agent-runtime/understanding-by-design/SKILL.md',
    'openmaic-skills/agent-runtime/deep-research/outline-constraints.json',
    'openmaic-skills/agent-runtime/deep-research/SKILL.md',
    'openmaic-skills/agent-runtime/vocational/outline-constraints.json',
    'openmaic-skills/agent-runtime/vocational/SKILL.md',
    'openmaic-skills/agent-runtime/slide-dsl/SKILL.md',
    'openmaic-skills/agent-runtime/k12-core-literacy-planning/SKILL.md',
    'openmaic-skills/agent-runtime/k12-core-literacy-planning/references/subjects/languages.md',
    'openmaic-skills/agent-runtime/k12-core-literacy-planning/references/subjects/mathematics.md',
    'openmaic-skills/agent-runtime/k12-core-literacy-planning/references/subjects/science.md',
    'openmaic-skills/agent-runtime/k12-core-literacy-planning/references/subjects/humanities.md',
    'openmaic-skills/agent-runtime/k12-core-literacy-planning/references/core-literacy.md',
    'openmaic-skills/agent-runtime/learning-to-learn/SKILL.md',
    'openmaic-skills/agent-runtime/curriculum-planner/SKILL.md',
    'openmaic-skills/agent-runtime/stage-design/SKILL.md',
    'openmaic-skills/agent-runtime/style-clone/outline-constraints.json',
    'openmaic-skills/agent-runtime/style-clone/SKILL.md',
    'openmaic-skills/agent-runtime/spiral-curriculum/SKILL.md',
    'openmaic-skills/openmaic/SKILL.md',
    'openmaic-skills/openmaic/references/extend-cookbook.md',
    'openmaic-skills/openmaic/references/extend.md',
    'openmaic-skills/openmaic/references/provider-keys.md',
    'openmaic-skills/openmaic/references/live-demo.md',
    'openmaic-skills/openmaic/references/clone.md',
    'openmaic-skills/openmaic/references/extend-sdk.md',
    'openmaic-skills/openmaic/references/startup-modes.md',
    'openmaic-skills/openmaic/references/generate-flow.md',
  ],
  public: [
    'classroom-player/index.html', 'classroom-player/player.css', 'classroom-player/player.js',
    'classroom-player/openmaic.html', 'classroom-player/openmaic.js', 'classroom-player/openmaic-content.js',
    'classroom-player/archive-edit.js',
    'classroom-player/slide-layout.js', 'classroom-player/stage.html', 'classroom-player/stage.js', 'classroom-player/stage.css',
    'vendor/openmaic-stage/SHA256SUMS', 'vendor/openmaic-stage/README.md',
    'vendor/openmaic-standalone/LICENSES.txt', 'vendor/openmaic-standalone/README.md',
    'vendor/openmaic-standalone/SHA256SUMS', 'vendor/openmaic-standalone/restore.patch',
    'index.html', 'snapshot.html', 'brand/mentory-logo.png', 'brand/mentory-icon.png', 'app.css', 'workbench.css', 'plan-calendar.css', 'course-library.css', 'library-reader.css', 'learning-notebook.css', 'tutor-reader.css', 'studio.css',
    'board-history.js', 'board-anchors.js', 'board-drafts.js', 'board-reading.js', 'board-reference.js', 'board-passage.js', 'board-selection.js', 'board-history.css', 'navigation.css', 'classroom.css', 'study-surfaces.css',
    'composer-delivery.js', 'composer-model.js', 'composer-picker.js', 'composer-picker.css', 'voice-settings.js', 'classroom-tts-settings.js', 'app.js', 'video-stage.js', 'video-stage.css', 'ui-upgrade.css', 'ui-controls.css', 'workspace-route.js', 'workspace-context.js', 'workspace-layout.js', 'board.js', 'course-directory.js', 'teacher-avatar.js', 'course-library.js', 'library-reader.js', 'graph-widget.js', 'ink.js', 'learning-notebook.js', 'settings.js', 'settings.css', 'learning-records.js',
    'markdown.js', 'material-index.js', 'material-upload-wire.js', 'model-connection.js', 'agent-access.js', 'native-cards.js', 'planner.js', 'plan-calendar.js', 'teaching-visuals.js', 'text-utils.js', 'tutor-reader.js', 'tutor-reader-directory.js', 'voice-input.js', 'widget-shell.js','graph-widget.css',
    'agent-activity.js', 'model-usage.js', 'capability-settings.js', 'group-work.js', 'scheduled-tasks.js', 'native-view.js', 'native-secrets.js', 'vendor/native-view-react.js', 'vendor/ds-bot-source.js', 'vendor/openmaic-slide.js',
    'showcase-mode.js', 'widget-render.js',
  ],
  server: [
    'update-check.mjs',
    'video-workspace.mjs','video-classrooms.mjs','package-paths.mjs','local-browser.mjs',
    'classroom-widget.mjs','classroom-project-content.mjs','classroom-project-progress.mjs','classroom-quiz-runtime.mjs',
    'model-usage.mjs','conversation-context.mjs','index.mjs', 'app.mjs', 'advisor-memory.mjs', 'agent-access.mjs', 'agreements.mjs', 'agreement-files.mjs', 'config.mjs', 'connections.mjs', 'model-providers.mjs', 'model-selection.mjs', 'course-library.mjs', 'course-management.mjs', 'data-lock.mjs', 'error-copy.mjs', 'mock-runtime.mjs',
    'graph-widget.mjs', 'learning.mjs', 'material-types.mjs', 'material-index.mjs', 'materials.mjs', 'planning.mjs',
    'board-history.mjs', 'board-passage.mjs', 'library-directory.mjs', 'reader.mjs', 'local-tools.mjs', 'snapshots.mjs', 'source-collections.mjs', 'directory-attachments.mjs', 'source-revisions.mjs', 'speech.mjs', 'speech.yml', 'spreadsheet-text.mjs', 'store.mjs', 'classroom-artifact.mjs', 'classroom-stage-model.mjs', 'classroom-llm.mjs', 'classroom-project.mjs', 'classroom-media.mjs', 'classroom-pptx.mjs', 'classroom-pptx-worker.mjs', 'classroom-director.mjs', 'vendor/openmaic-director/SHA256SUMS', 'classroom-cover.mjs', 'classroom-export-voice.mjs', 'classroom-editor.mjs', 'classroom-export.mjs', 'classroom-budget.mjs', 'classroom-model.mjs', 'classroom-provider.mjs', 'classroom-tts.mjs', 'classroom-tts-models.mjs', 'classroom-work.mjs', 'submission-evidence.mjs',
    'vendor/openmaic-projects/future-self-lite/docs/brief.md', 'vendor/openmaic-projects/future-self-lite/project.json', 'vendor/openmaic-projects/future-self-lite/skeleton/PLAN.md', 'vendor/openmaic-projects/future-self-lite/skeleton/src/main.py', 'vendor/openmaic-projects/future-self-lite/skills/A-decisions.md', 'vendor/openmaic-projects/future-self-lite/skills/A-implement.md', 'vendor/openmaic-projects/future-self-lite/skills/A-intro.md', 'vendor/openmaic-projects/future-self-lite/skills/A-plan.md', 'vendor/openmaic-projects/future-self-lite/skills/A-recap.md', 'vendor/openmaic-projects/future-self-lite/skills/SKILL.md', 'vendor/openmaic-projects/future-self-lite/tests/check.py', 'vendor/openmaic-projects/future-self-lite/tests/message.json',
    'teaching-tools.mjs', 'scheduled-turns.mjs', 'visual-widgets.mjs', 'widget-labels.mjs', 'widgets.mjs',
    'runtime/classroom-continuity.mjs','runtime/course-file-policy.mjs','runtime/course-groups.mjs','runtime/course-roster.mjs','runtime/bootstrap.mjs', 'runtime/ds-bot-host.mjs', 'runtime/group-work.mjs', 'runtime/index.mjs', 'runtime/native-cards.mjs', 'runtime/native-secrets.mjs', 'runtime/schedule-delivery.mjs', 'runtime/teacher-memory.mjs', 'runtime/openmaic.mjs', 'runtime/tool-access.mjs', 'runtime/workspace-discovery.mjs',
    'runtime/capability-settings.mjs', 'runtime/lesson-helper.mjs', 'runtime/tool-notation.mjs', 'runtime/tool-outcomes.mjs', 'runtime/native-ownership.mjs', 'runtime/teacher-models.mjs',
    'templates/index.mjs', 'workspace-state.mjs',
    'templates/advisor/AGENTS.md', 'templates/advisor/onboarding.md', 'templates/advisor/teaching.md', 'templates/advisor/identity.md',
    'templates/tutor/onboarding.md', 'templates/tutor/teaching.md', 'templates/tutor/identity.md',
    'templates/tutor/AGENTS.teacher.md',
  ],
  'docs/licenses': [
    'DS-Bot-Apache-2.0.txt', 'DS-Bot-NOTICE.txt', 'DeepSeek-Harness-LICENSE.txt', 'DeepSeek-native-system-BSD-3-Clause.txt',
    'JSXGraph-MIT.txt', 'KaTeX-MIT.txt', 'OpenMAIC-generation-MIT.txt', 'dsh-openmaic-MIT.txt', 'highlight.js-BSD-3-Clause.txt',
    'markdown-it-MIT.txt', 'mathjs-Apache-2.0.txt', 'pngjs-MIT.txt',
  ],
};
await fs.mkdir(outputRoot, { recursive: true });
const stage = await fs.mkdtemp(path.join(outputRoot, '.student-'));
const destination = path.join(stage, 'Mentory');
const paths = new Set([...Object.entries(groups).flatMap(([dir,names])=>names.map(name=>path.join(dir,name))),
  ...standaloneHashes.keys()]);
const json = value => JSON.stringify(value, null, 2) + '\n';
const upstreamClient = '.runtime/openmaic/lib/client.js';
const upstreamClientHash = 'ffb5bcb99f460a75eebab3df5666d54c0d29d33c700146323939082d95fbf549';

async function copyFile(source, target) {
  const filename = path.join(root, source);
  const real = await fs.realpath(filename);
  if (real !== filename || !(await fs.stat(real)).isFile()) throw Error('发行条目必须是项目内的普通文件：' + source);
  const standaloneHash=standaloneHashes.get(source);
  const binary = /\.(png|jpe?g|webp|gif|ico)$/i.test(target);
  let content = await fs.readFile(real, binary || standaloneHash ? undefined : 'utf8');
  if(standaloneHash && createHash('sha256').update(content).digest('hex')!==standaloneHash)
    throw Error('OpenMAIC standalone 资产摘要不一致：'+source);
  if (!binary && !standaloneHash) {
    if (content.includes(root) || content.includes(homedir() + path.sep)) throw Error('发行文件包含开发机路径：' + source);
    if (source === upstreamClient) {
      // The upstream self-contained client bundle includes source comments with
      // import examples. Verify its pinned bytes instead of treating them as imports.
      if (createHash('sha256').update(content).digest('hex') !== upstreamClientHash) throw Error('OpenMAIC 客户端与锁定的上游构建不一致。');
    } else if (/\.(m?js)$/.test(target)) {
      for (const match of content.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?)['"](\.\.?\/[^'"]+)['"]/g)) {
        const dependency = path.normalize(path.join(path.dirname(target), match[1]));
        if (!paths.has(dependency) && !['package.json','server/mock-runtime.mjs'].includes(dependency)) {
          throw Error(`请将运行依赖列入发行清单：${source} → ${dependency}`);
        }
      }
    }
    if (target.endsWith('.html')) {
      for (const match of content.matchAll(/<(?:link|script)\b[^>]*?\b(?:src|href)="\/((?!vendor\/)[^"]+)"/g)) {
        const asset=match[1].split(/[?#]/,1)[0];
        if (!paths.has('public/' + asset)) throw Error(`请将页面资源列入发行清单：${source} → ${match[1]}`);
      }
    }
  }
  const where = path.join(destination, target);
  await fs.mkdir(path.dirname(where), { recursive: true });
  const executable = target.endsWith('.sh') || target === 'scripts/mentory' || target.endsWith('.desktop');
  await fs.writeFile(where, content, { mode: executable ? 0o755 : 0o644 });
}

try {
  await Promise.all(Array.from(paths, filename=>copyFile(filename,filename)));
  const handbook = await fs.readFile(path.join(root, 'docs/USER-GUIDE.md'), 'utf8');
  const manuals = [...handbook.matchAll(/^## (学生使用手册|数据、备份与恢复)\n([\s\S]*?)(?=^## |(?![\s\S]))/gm)];
  if (manuals.length !== 2 || handbook.includes(root) || handbook.includes(homedir() + path.sep))
    throw Error('学生手册章节缺失或包含开发机路径。');
  const docs = path.join(destination, 'docs');
  await fs.mkdir(docs, {recursive:true});
  const manualNames = {'学生使用手册':'USER_GUIDE.md','数据、备份与恢复':'DATA_AND_RECOVERY.md'};
  await Promise.all(manuals.map(([,title,body])=>
    fs.writeFile(path.join(docs, manualNames[title]), '# ' + title + '\n\n' + body.trim() + '\n')));

  await fs.writeFile(path.join(destination, 'README.md'), `# Mentory · 学生版

解压后，在 Mentory 目录打开终端，首次安装并启动应用。

\`\`\`bash
./scripts/install.sh
./scripts/mentory
\`\`\`

学习空间会在浏览器打开。首次使用时，请在设置里连接自己的模型。使用步骤见[安装与模型连接](docs/USER_GUIDE.md#安装与模型连接)，搬迁学习空间见[数据与恢复](docs/DATA_AND_RECOVERY.md)。
`);
  const scripts = { start: manifest.scripts.start, doctor: manifest.scripts.doctor };
  await fs.writeFile(path.join(destination, 'package.json'), json({...manifest, scripts}));
  const upstream = JSON.parse(await fs.readFile(path.join(root,'docs/UPSTREAM.lock.json'),'utf8'));
  await fs.writeFile(path.join(docs,'UPSTREAM.lock.json'),json({sources:upstream.sources.map(({name,url,commit})=>({name,url,commit})),installed_runtime:upstream.installed_runtime}));
  const archive = path.join(stage, 'student.tar.gz');
  await promisify(execFile)('tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '-czf', archive, '-C',stage,'Mentory']);
  await fs.rename(archive, output);
  console.log(output);
  console.error('SHA-256', createHash('sha256').update(await fs.readFile(output)).digest('hex'));
} finally {
  await fs.rm(stage, {recursive:true, force:true});
}
