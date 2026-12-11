import {connectionIdentity, runtimeProvider} from '../connections.mjs';
import {resolveModelSelection} from '../model-selection.mjs';

export function teacherModelPreference(config, teacher, bot) {
  const connection = connectionIdentity(config);
  const saved = bot?.mentoryModelConnection === connection ? bot : bot?.mentoryModelArchive?.[connection];
  if (!saved) return teacher.modelPreferences?.[connection];
  const prefix = runtimeProvider(config)+'/';
  if (typeof saved.model === 'string' && saved.model.startsWith(prefix)) {
    return {model:saved.model.slice(prefix.length),effort:saved.effort ?? undefined};
  }
}

// In the pinned host updateBot/applyModel would also reselect other parts
// and group members. Save the native default fields without selecting a Session.
export async function saveTeacherModel(bots, config, teacher, bot, selection) {
  const connection = connectionIdentity(config);
  if (selection === undefined && connection === bot.mentoryModelConnection) return;
  await bots.save({required:true,beforeSnapshot:()=>{
    if (bots.botOf(bot.id) !== bot) throw Error('DS Bot 设置已在另一处更新。');
    const previousConnection = bot.mentoryModelConnection;
    const archived = bot.mentoryModelArchive?.[connection];
    const chosen = selection ?? (archived ? undefined : resolveModelSelection(config,
      teacherModelPreference(config,teacher,bot),{fallback:true}));
    const model = chosen ? runtimeProvider(config)+'/'+chosen.model : archived.model ?? undefined;
    const effort = chosen ? chosen.effort ?? undefined : archived.effort ?? undefined;
    const current = {model,effort,mentoryModelConnection:connection};
    if (model !== bot.model) current.blocked = undefined;
    if (previousConnection && connection !== previousConnection) {
      current.mentoryModelArchive = {...bot.mentoryModelArchive,
        [previousConnection]:{model:bot.model ?? null,effort:bot.effort ?? null}};
    }
    const original = Object.getOwnPropertyDescriptors(bot);
    for (const [field,value] of Object.entries(current)) {
      if (value === undefined) delete bot[field];
      else bot[field] = value;
    }
    return ()=>{
      if (bots.botOf(bot.id) !== bot) return;
      for (const [field,value] of Object.entries(current)) {
        if (bot[field] !== value) continue;
        if (Object.hasOwn(original,field)) Object.defineProperty(bot,field,original[field]);
        else delete bot[field];
      }
    };
  }});
}
