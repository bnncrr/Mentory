import {createRequire} from 'node:module';
import {cp} from 'node:fs/promises';
import path from 'node:path';
import {normalizeOpenMaicBundle} from './portable-output.mjs';

const [source, output] = process.argv.slice(2).map(value => path.resolve(value));
const {build} = createRequire(source+'/package.json')('esbuild');
const adapters = new Map([
  ['@/lib/ai/llm', "import {streamText,generateText} from 'ai'; export const streamLLM=o=>streamText({...o,maxRetries:0}); export const callLLM=o=>generateText({...o,maxRetries:0});"],
  ['@/lib/ai/providers', 'export const PROVIDERS={}; export const preservesReasoningForModel=()=>false;'],
  ['server-only', ''],
  ['./user-skills', 'export const listUserSkills=async()=>[];'],
]);
const entry=`
  import { getBuiltInAgent } from '@/lib/orchestration/registry/built-in';
  export const defaultClassroomAgents = ['default-1','default-2','default-3'].map(id=>{
    const {name,role,persona}=getBuiltInAgent(id);
    return {name,role,persona};
  });
  export {runPiDirectorLoop} from '@/lib/chat/pi/director-loop';
  export {getActionsForRole} from '@/lib/orchestration/registry/types';
  export {createOpenAI} from '@ai-sdk/openai';
  export {createAnthropic} from '@ai-sdk/anthropic';
  export {generateWithOpenAIImage} from '@/lib/media/adapters/openai-image-adapter';
  export {generateWithSeedance} from '@/lib/media/adapters/seedance-adapter';
  export * as projectTransitions from '@/lib/pbl/v3/domain/orchestration/transition';
  export {currentStage,currentMilestone} from '@/lib/pbl/v3/domain/orchestration/state';
  export {judgeQuiz} from '@/lib/pbl/v3/domain/orchestration/quiz';
  export {projectSchema} from '@/lib/pbl/v3/domain/project/project-schema';
  export {projectHeroDetails} from '@/lib/server/pbl-v3/project-hero';
  export {evaluationCommand,evaluationOutcome} from '@/lib/server/pbl-v3/evaluation';
`;
const result = await build({
  absWorkingDir:source, tsconfig:source+'/tsconfig.json', platform:'node', target:'node22', format:'cjs',
  stdin:{contents:entry,
    sourcefile:'mentory-director.ts', resolveDir:source, loader:'ts'},
  outfile:output+'/director.cjs', bundle:true, minify:true, metafile:true, legalComments:'linked',
  loader:{'.md':'text','.svg':'text'}, external:['bufferutil','utf-8-validate'],
  plugins:[{name:'mentory-director',setup(build){
    build.onResolve({filter:/^(?:@\/lib\/ai\/(?:llm|providers)|\.\/user-skills|server-only)$/}, args => {
      if (args.path === './user-skills' && !args.importer.endsWith('lib/server/agent-runtime/skills.ts')) return;
      return {path:args.path,namespace:'mentory-adapter'};
    });
    build.onLoad({filter:/.*/,namespace:'mentory-adapter'},args=>({contents:adapters.get(args.path),resolveDir:source}));
  }}],
});
if (!Object.keys(result.metafile.inputs).some(file=>file.endsWith('lib/chat/pi/director-loop.ts')))
  throw Error('Missing native Pi Director');
await normalizeOpenMaicBundle(path.join(output,'director.cjs'),{director:true});
await cp(source+'/LICENSE', output+'/LICENSE');
