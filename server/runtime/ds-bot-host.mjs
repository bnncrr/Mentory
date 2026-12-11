import {createHash} from 'node:crypto';
import {realpathSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {dirname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {upstreamImport, resolveUpstream} from './bootstrap.mjs';
import {installHelperIsolation} from './lesson-helper.mjs';

export const name = 'mentory-ds-bot';
export const {inject} = await upstreamImport('ds-bot');

const partsDigest = '5c36ae691ed800b2268f8655438d6eb2f8300086ece5e04c7f69e8e7ae07ec1d';
const resumeDigest = '8828ebecff8b469f9773ad4020f755962befa628913d343240f6b7f7b8c3b1ee';
const handoffsDigest = '7a5a56808d7af1cf9642fb77f4f02237c641d9108a1ddfd79c4bd42bb63e77c0';
const storeDigest = '0000c7ea794160c744bb2d46f70dc6a20fa931a73cbc86a19e7ad9af788b9f0f';
const contextCheck = "      void checkContext(agent).catch(error => rt.warn('ds-bot: context check for %s failed: %s', agent.id, error))";
const trackedCheck = [
  "      const check = checkContext(agent).catch(error => rt.warn('ds-bot: context check for %s failed: %s', agent.id, error))",
  '      const pending = Promise.all([contextChecks.get(agent.id), check])',
  '      contextChecks.set(agent.id, pending)',
  '      void pending.finally(() => {',
  '        if (contextChecks.get(agent.id) === pending) contextChecks.delete(agent.id)',
  '      })',
].join('\n');

function trackContextChecks(source) {
  return source.replace('  const switches = new Map()', [
    '  const switches = new Map()',
    '  const contextChecks = new Map()',
    '  const returningParts = new Set()',
    '  rt.contextCheckFor = sessionId => contextChecks.get(sessionId)',
    '  rt.switchJobFor = sessionId => switches.get(sessionId)',
    '  rt.partReturningFor = botId => [...returningParts].some(job => job.botId === botId)',
  ].join('\n')).replace(contextCheck, trackedCheck)
    .replace('    switches.set(agent.id, job)', [
      '    if (place.botId !== undefined && place.roomId === undefined && (resume || overflow)) {',
      '      job.mentoryResume = randomUUID()',
      '      job.mentoryOriginTurn = rt.liveOf(agent.id).turn',
      '    }',
      '    switches.set(agent.id, job)',
    ].join('\n')).replace('    delete source.rpcId', [
      '    delete source.rpcId',
      '    if (job.mentoryResume !== undefined) source.mentoryResume = job.mentoryResume',
    ].join('\n')).replace('        switches.delete(agent.id)', [
      '        if (!job.moved && job.botId !== undefined && job.roomId === undefined) returningParts.add(job)',
      '        switches.delete(agent.id)',
    ].join('\n')).replace(
      "      .catch(error => rt.warn('ds-bot: the switch of %s did not finish: %s', agent.id, error))",
      "      .finally(() => returningParts.delete(job))\n      .catch(error => rt.warn('ds-bot: the switch of %s did not finish: %s', agent.id, error))",
    );
}

function deferPartRecovery(source) {
  return trackContextChecks(source)
    .replaceAll(/AbortSignal\.timeout\((?:NOTE_TIMEOUT_MS|STEWARD_TIMEOUT_MS|HANDOFF_READ_MS|HISTORY_TIMEOUT_MS)\)/g,
      'new AbortController().signal').replace(
    "    const timer = setTimeout(() => void heldBack().catch(error => rt.warn('ds-bot: handing on input kept in earlier parts failed: %s', error)), RESUME_DELAY_MS)\n    timer.unref?.()\n    return () => clearTimeout(timer)",
    "    return rt.config.scheduleClassroomRecovery(() => void heldBack().catch(error => rt.warn('ds-bot: handing on input kept in earlier parts failed: %s', error)), RESUME_DELAY_MS)",
  ).replace('  async function checkContext(agent) {',
    '  async function checkContext(agent) {\n    if (rt.config.isClassroomRecoveryPaused()) return')
    // A failed idle checkpoint can be retried on the next turn. At the hard
    // limit, let the native overflow recovery preserve the queued question.
    .replace(
      "      rt.warn('ds-bot: condensing %s failed: %s', agent.id, error)\n      return false",
      "      rt.warn('ds-bot: condensing %s failed: %s', agent.id, error)\n      return inTurn || (before ?? 0) >= lines.hard ? false : undefined",
    );
}

// The native writer supplies transactions, deduplication, topics and recovery.
// Allow the trusted classroom wrapper to supply the already verified product
// message anchor instead of guessing which native input taught the fact.
export async function importTeacherMemoryHost(url) {
  const scoped = pathToFileURL(realpathSync(url)).href + '?mentory-memory';
  const hook = registerHooks({
    load(specifier, context, next) {
      const loaded = next(specifier, context);
      if(specifier!==scoped)return loaded;
      const source=Buffer.from(loaded.source).toString('utf8');
      if(createHash('sha256').update(source).digest('hex')!=='e9ee37c8997affec9af80a98f82829fef81a89797475131a0a3d4401001d496b')
        throw new Error('Mentory 需要核对新版本 DS Bot 的个人记忆来源接口。');
      return {...loaded,source:source.replace(
        '...await metaFor(context.caller, context.scope), ...(until',
        '...await metaFor(context.caller, context.scope), ...(exec.mentoryMemorySource ?? {}), ...(until',
      ).replace(
        'loaded = await settled(() => scopes.map(scope => ({ scope, tag: tagOf(scope, self), label: labelOf(scope, self), files: loadScope(scope) })))',
        'loaded = await settled(() => Promise.all(scopes.filter(scope => exec.mentoryRecallScope?.(scope) ?? true).map(async scope => ({ scope, tag: tagOf(scope, self), label: labelOf(scope, self), files: exec.mentoryRecallFiles ? await exec.mentoryRecallFiles(scope, today()) : loadScope(scope) }))))',
      )};
    },
  });
  try{return await import(scoped);}
  finally{hook.deregister();}
}

function deferInterruptedRecovery(source) {
  // A scoped continuation can finish while recovery is held. Keep the notes
  // from the previous runtime when that new turn writes its own inflight state.
  return source.replace('latest = JSON.stringify({ turns, queued })',
    'latest = JSON.stringify({ turns: { ...interrupted.turns, ...turns }, queued })').replace(
    [
      '    const timer = pending',
      "      ? setTimeout(() => void resumeAll().catch(error => rt.warn('ds-bot: picking up interrupted work failed: %s', error)), RESUME_DELAY_MS)",
      "      : setTimeout(() => void rt.load().then(() => rt.settleRoomBatches?.()).catch(error => rt.warn('ds-bot: settling group batches failed: %s', error)), 0)",
      '    timer?.unref?.()',
    ].join('\n'),
    [
      '    const cancel = pending',
      "      ? rt.config.scheduleClassroomRecovery(() => void resumeAll().catch(error => rt.warn('ds-bot: picking up interrupted work failed: %s', error)), RESUME_DELAY_MS)",
      "      : rt.config.scheduleClassroomRecovery(() => void rt.load().then(() => rt.settleRoomBatches?.()).catch(error => rt.warn('ds-bot: settling group batches failed: %s', error)), 0)",
    ].join('\n'),
  ).replace('      clearTimeout(timer)', '      cancel()');
}

function deferLostHandoffs(source) {
  return source.replace(
    [
      '    const timer = setTimeout(() => {',
      "      void rt.load().then(() => reconcileLostWorks()).catch(error => rt.warn('ds-bot: lost waits not settled: %s', error))",
      '    }, 0)',
      '    return () => clearTimeout(timer)',
    ].join('\n'),
    [
      '    return rt.config.scheduleClassroomRecovery(() => {',
      "      void rt.load().then(() => reconcileLostWorks()).catch(error => rt.warn('ds-bot: lost waits not settled: %s', error))",
      '    }, 0, { keepRef: true })',
    ].join('\n'),
  );
}

const capabilitiesDigest = 'de00bf540137da28f4bd3e28cec2af87b95a5f9672e4f5461da9c9e94a1cc1c3';
const rosterDigest = 'fa5741b24b473d6d300824fd4e5a23cc676578877846f391a2ce4bffeacdc06f';
const groupsDigest = '22265ba10a4e0936a59dc3137136dce4eb7e4a6a2467fea2be9df10a8c9ee7b7';

function scopeCourseRoster(source) {
  return source
    .replace('function checkMembers(members)', 'function checkMembers(members, mentoryManaged)')
    .replace('if (members.length > ROOM_MAX_MEMBERS)', 'if (!mentoryManaged && members.length > ROOM_MAX_MEMBERS)')
    .replace('mode, admin, createdBy, section, sectionId } = {})', 'mode, admin, createdBy, section, sectionId, mentoryManaged = false } = {})')
    .replace('    checkMembers(members)\n    const custom', '    checkMembers(members, mentoryManaged)\n    const custom')
    .replaceAll('members, custom, notice, mode, adminId, createdBy, section, sectionId }',
      'members, custom, notice, mode, adminId, createdBy, section, sectionId, mentoryManaged }')
    .replace('      checkMembers(live)', '      checkMembers(live, mentoryManaged)')
    .replace('        members: live,', '        members: live,\n        ...(mentoryManaged && { mentoryManaged: true }),')
    .replace('if (members.length !== current.length || members.some(member => !current.includes(member))) checkMembers(members)',
      `if (members.length !== current.length || members.some(member => !current.includes(member))) {
      const trusted = room.mentoryManaged && actorId === undefined && patch[Symbol.for('mentory.course-roster')] === true
      if (room.mentoryManaged && !trusted) throw new Error('请在 Mentory 的课程目录管理群成员。')
      checkMembers(members, trusted)
    }`);
}

function boundCourseRounds(source) {
  return source
    .replace("timer = setTimeout(() => finish({ missed: true }), ROOM_REPLY_TIMEOUT_MS)",
      "if (!room.mentoryManaged) timer = setTimeout(() => finish({ missed: true }), ROOM_REPLY_TIMEOUT_MS)")
    .replace("if (room.idlePaused === undefined && (room.idleRelays ?? 0) < ROOM_IDLE_RELAY_LIMIT) return false",
      "if (room.mentoryManaged || room.idlePaused === undefined && (room.idleRelays ?? 0) < ROOM_IDLE_RELAY_LIMIT) return false")
.replace('    const peers = room.members.filter(id => id !== member.id)',
    `    const policy = room.mentoryManaged && rt.mentoryGroupPolicy(room, round)
    const participants = policy ? policy.peers(member.id, room, round) : room.members
    const peers = participants.filter(id => id !== member.id)`)
    .replace('    const earlier = lines.filter(line => line.seq < round.startSeq).slice(-ROOM_EARLIER_MAX)',
      '    const earlier = lines.filter(line => line.seq < round.startSeq).slice(-(policy ? policy.earlier : ROOM_EARLIER_MAX))')
    .replace('    const current = lines.filter(line => line.seq >= round.startSeq)',
      `    const current = lines.filter(line => line.seq >= round.startSeq)
    if (policy) policy.trimTranscript(current)`)
    .replace('...placeLines(round, slot),',
      '...placeLines(policy ? { ...round, slots: round.slots.filter(other => other === slot || participants.includes(other.id)) } : round, slot),')
    .replace('    const turns = new Set()\n    let due = true',
      `    const turns = new Set()
    const policy = room.mentoryManaged && rt.mentoryGroupPolicy(room, round)
    let due = true`)
    .replace('      for (const slot of round.slots) {\n        if (!startable(round, slot)) continue',
      `      if (policy) rt.mentoryGroupQueue(room, round.slots.filter(slot => slot.status === 'waiting').map(slot => slot.id))
      for (const slot of round.slots) {
        if (!startable(round, slot)) continue`)
    .replace('passed: round.passed, failed: round.failed, ...(signal.aborted',
      `passed: round.passed, failed: round.failed,
        ...(room.mentoryManaged && {
          deferredIds: [...new Set(round.slots.filter(slot => slot.status === 'deferred' || slot.status === 'waiting').map(slot => slot.id))],
          passedIds: [...new Set(round.slots.filter(slot => slot.status === 'passed').map(slot => slot.id))],
        }), ...(signal.aborted`);
}

export function createGroupPolicy({context=81920}={}) {
  const chars=Math.max(1,Math.floor(context*2));
  return {chars,earlier:Infinity,
    peers(memberId,room,round){
      return [...new Set([memberId,room.admin,...round.slots.filter(slot=>slot.status==='speaking').map(slot=>slot.id),
        ...round.slots.filter(slot=>!['waiting','deferred'].includes(slot.status)).map(slot=>slot.id),
        ...round.slots.filter(slot=>slot.status==='waiting').map(slot=>slot.id),
        ...room.members])].filter(Boolean);
    },
    trimTranscript(lines){
      // Keep the opener and newest complete lines; the native reader can find the rest by sequence.
      let remaining=Math.max(0,chars-String(lines[0]?.text??'').length);
      let first=lines.length;
      while(first>1){
        const size=String(lines[first-1].text??'').length+100;
        if(size>remaining)break;
        remaining-=size;
        first--;
      }
      if(first>1)lines.splice(1,first-1);
    },
  };
}

function scopeCapabilities(source) {
  const native = '  const botOfSession = sessionId => (rt.isBotSession(sessionId) ? rt.botOf(rt.selfOf(sessionId)) : undefined)';
  const scoped = [
    '  const botOfSession = sessionId => {',
    "    if (ctx.get?.('permissionPresets')?.catalog().defaultPreset !== 'danger-full-access') return undefined",
    '    const bot = rt.botOf(rt.chatOwners.get(sessionId))',
    '    if (bot?.openParts?.some(part => part.mindalongDelegation === true && part.sessionId === sessionId)) return undefined',
    '    return bot',
    '  }',
  ].join('\n');
  return source.replace(native, scoped);
}

const toolsDigest = 'fe0999ab2972385108d612eb743a4170cbc1ad3eabe0d2be1c42edd55e280dc4';

function scopeDirectoryPeers(source) {
  // Keep the native directory's lookup and room visibility. A peer's active
  // chat may give statusOf the private tool target or another room's name.
  return source.replace('    const model = bot.appliedModel ?? bot.model', [
    '    if (bot.id !== self) {',
    "      const labels = [bot.role, rt.isMain(bot.id) ? 'Main Bot' : ''].filter(Boolean).join(', ')",
    "      return `- ${bot.name}${labels ? ` (${labels})` : ''}`",
    '    }',
    '    const model = bot.appliedModel ?? bot.model',
  ].join('\n')).replace(
    "    const now = bot.id === self ? '' : `\\n  now: ${rt.statusOf(bot.id)}`\n"+
    "    return `- ${bot.name}${tags ? ` (${tags})` : ''}${job}${now}`",
    "    return `- ${bot.name}${tags ? ` (${tags})` : ''}${job}`",
  ).replace('with its role, what it does and what it is doing right now, and the group chats you can see.',
    'with its public role, details for your own Bot, and the group chats you can see.');
}

// DS Bot takes its snapshot in the write queue. Apply the default there so a
// different queued save cannot publish the change before it is confirmed.
function serializeBotDefault(source) {
  return source.replace('const save = ({ required = false } = {})',
    'const save = ({ required = false, beforeSnapshot } = {})')
    .replace('      const snapshot = JSON.stringify(state)\n      const temp',
      '      let rollback\n      const temp')
    .replace('      try {\n        await mkdir(home, { recursive: true })\n        const ensureLock',
      '      try {\n        rollback = beforeSnapshot?.()\n        const snapshot = JSON.stringify(state)\n        await mkdir(home, { recursive: true })\n        const ensureLock')
    .replace('      } catch (error) {\n        await unlink(temp).catch(() => {})\n        throw error',
      '      } catch (error) {\n        rollback?.()\n        await unlink(temp).catch(() => {})\n        throw error');
}

async function importHost() {
  const packageDir = dirname(resolveUpstream('ds-bot/package.json'));
  const hostUrl = pathToFileURL(realpathSync(join(packageDir, 'index.js'))).href + '?mentory';
  const patches = new Map([
    ['parts.js', partsDigest, deferPartRecovery],
    ['resume.js', resumeDigest, deferInterruptedRecovery],
    ['handoffs.js', handoffsDigest, deferLostHandoffs],
    ['capabilities.js', capabilitiesDigest, scopeCapabilities],
    ['roster.js', rosterDigest, scopeCourseRoster],
    ['groups.js', groupsDigest, boundCourseRounds],
    ['tools.js', toolsDigest, scopeDirectoryPeers],
    ['store.js', storeDigest, serializeBotDefault],
  ].map(([file, digest, transform]) => {
    const url = pathToFileURL(realpathSync(join(packageDir, 'src/host', file))).href;
    return [url + '?mentory', {file, digest, transform}];
  }));
  // Isolate the patched host imports so other consumers can use the same
  // upstream unmodified files, including DS Bot's card formatting helpers.
  const hook = registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      const url = resolved.url + '?mentory';
      return context.parentURL === hostUrl && patches.has(url) ? {...resolved, url} : resolved;
    },
    load(url, context, next) {
      const loaded = next(url, context);
      const patch = patches.get(url);
      if (!patch) return loaded;
      const source = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8');
      if (createHash('sha256').update(source).digest('hex') !== patch.digest) {
        throw new Error('Mentory 需要核对新版本 DS Bot 的 ' + patch.file + ' 接口。');
      }
      return {...loaded, source: patch.transform(source)};
    },
  });
  try { return await import(hostUrl); }
  finally { hook.deregister(); }
}

export async function apply(ctx, config) {
  const {createRuntime} = await importHost();
  installHelperIsolation(ctx);
  let recoveryPaused = config.classroomRecoveryPaused === true;
  const deferredRecovery = new Set();
  function scheduleClassroomRecovery(callback, delay, {keepRef = false} = {}) {
    let timer;
    const start = () => {
      timer = setTimeout(callback, delay);
      if (!keepRef) timer.unref();
    };
    if (recoveryPaused) deferredRecovery.add(start);
    else start();
    return () => {
      deferredRecovery.delete(start);
      clearTimeout(timer);
    };
  }
  const bots = createRuntime(ctx, {...config, scheduleClassroomRecovery, isClassroomRecoveryPaused: () => recoveryPaused});
  const groupScopes=new Map();
  const nativePolicies=new WeakMap();
  bots.mentoryGroupScopes=groupScopes;
  bots.mentoryGroupPolicy=(room,round)=>{
    const scope=groupScopes.get(room.id);
    if(scope)return scope.policy;
    if(!nativePolicies.has(round))nativePolicies.set(round,createGroupPolicy());
    return nativePolicies.get(round);
  };
  bots.mentoryGroupQueue=(room,ids)=>groupScopes.get(room.id)?.queued(ids);
  bots.resumeClassroomRecovery = () => {
    recoveryPaused = false;
    for (const start of deferredRecovery) start();
    deferredRecovery.clear();
  };
  if (typeof bots.contextCheckFor !== 'function' || typeof bots.switchJobFor !== 'function' || typeof bots.partReturningFor !== 'function') throw new Error('Mentory 无法跟踪 DS Bot 的会话整理。');
  await bots.load();
  await bots.setTeamWorkspace(config.workspace);
  ctx.provide('mentoryBots', bots);
}
