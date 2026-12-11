import {courseOnlyAgentAccess, fullAgentAccess} from '../agent-access.mjs';
import {courseFileTools} from './course-file-policy.mjs';

// These native operations would write a second roster or send a message without
// the course authorization and result ledger maintained by the teaching package.
const courseOwned = new Set([
  'create_bot', 'update_bot', 'message_bot', 'stop_bot',
  'create_group', 'update_group', 'delete_group', 'post_to_group',
]);

export const memoryTools = new Set(['remember','recall','forget']);
const directOnly = new Set([...memoryTools,'read_own_chat','list_bots']);
export const currentRoomTools = new Set(['read_group_chat', 'group_todo', 'group_task', 'group_goal']);
export const groupFileTools = new Set(['read','read_image','write','edit','bash','present','deliver_file']);
const groupTools = new Set([...currentRoomTools, ...memoryTools, 'group_relay', 'list_bots', 'read_course_material', 'read_shared_course_context', 'delegate_task']);

export const retiredTool = name => name === 'check_math';
export const isRetiredTool = name => ['teaching_skill','openmaic_skill'].includes(name) || retiredTool(name) || name === 'import_course_material' || name === 'update_preferences' || name === 'mark_exercise_reply' || name === 'initialize_learning_space' || name === 'complete_onboarding';

// DSH can declare schemas from its historical tool ledger, even when the
// current turn has no such tool. Preserve recorded calls and results.
export function withoutRetiredToolSchemas(options) {
  const retired=isRetiredTool;
  const {tools,toolHistory}=options;
  const active = tools?.some(tool=>retired(tool.name));
  const archived = toolHistory && (toolHistory.tools.some(tool=>retired(tool.name)) ||
    toolHistory.updates.some(update=>update.additions.some(tool=>retired(tool.name))));
  if(!active && !archived)return options;
  return {...options,
    ...(active && {tools:tools.filter(tool=>!retired(tool.name))}),
    ...(archived && {toolHistory:{...toolHistory,
      tools:toolHistory.tools.filter(tool=>!retired(tool.name)),
      updates:toolHistory.updates.map(update=>({...update,additions:update.additions.filter(tool=>!retired(tool.name))})),
    }}),
  };
}

// The official addition-only transport can keep the first declaration of a
// tool. Use current authorization and write schemas even in an existing session.
const currentToolSchemas = new Set([...memoryTools,'create_course','update_plan','course_directory','course_teachers',
  'write_course_agreement','write_global_agreement','register_course_materials','route_material','course_groups','deliver_file']);
export function currentToolHistory(options,{room=false}={}) {
  const history=options.toolHistory;
  if(!history)return history;
  const current=new Map(options.tools?.map(tool=>[tool.name,tool]));
  const scoped=name=>currentToolSchemas.has(name) || room && groupFileTools.has(name);
  if(!history.tools.some(tool=>scoped(tool.name)) &&
      !history.updates.some(update=>update.additions.some(tool=>scoped(tool.name))))return history;
  const project=tools=>tools.flatMap(tool=>{
    if(!scoped(tool.name))return [tool];
    const live=current.get(tool.name);
    return live?[{...live,deferLoading:tool.deferLoading}]:[];
  });
  return {...history,tools:project(history.tools),updates:history.updates.map(update=>({...update,additions:project(update.additions)}))};
}

// Each admitted local file or command route uses the Harness filesystem or
// subprocess sandbox. Browser, Office, MCP and host extensions require their
// own policy adapters before they can operate with a tightened preset.
const sandboxed = new Set([
  'read', 'read_image', 'write', 'edit', 'apply_patch', 'grep', 'glob',
  'bash', 'pwsh', 'job_list', 'job_output', 'job_kill', 'skill', 'load_workspace_dependencies', 'todo_write', 'present',
  'web_search', 'web_fetch', 'list_bot_models', 'read_group_chat',
  'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
  'ask_user', 'show_view', 'request_secret', 'list_secrets', ...directOnly,
]);

export function workspaceToolAllowed(name, {room, roomFiles, delegated, delegateSkills, privateTools, mode}) {
  if (room) return groupTools.has(name) || roomFiles && groupFileTools.has(name) &&
    (mode!=='read-only' || !['write','edit'].includes(name));
  if (delegated) return delegateSkills && name==='skill' || privateTools?.has(name) === true;
  if (courseOwned.has(name) || name === 'request_connector') return false;
  if (mode === courseOnlyAgentAccess) return privateTools?.has(name) || courseFileTools.has(name) ||
    directOnly.has(name) || ['skill','todo_write','list_bot_models','ask_user','show_view'].includes(name);
  return mode === fullAgentAccess || privateTools?.has(name) || sandboxed.has(name);
}
