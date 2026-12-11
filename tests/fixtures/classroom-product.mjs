import {mkdtemp, mkdir, copyFile, readFile, writeFile, rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';

const source = path.resolve('tests/fixtures/classroom-player');

// A deterministic strict artifact provider. It uses the committed, playable
// four-page sample and binds it to the requested course and classroom.
export async function productClassroom({courseId,classroomId}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'mentory-classroom-product-'));
  const manifest = JSON.parse(await readFile(path.join(source, 'classroom.json'), 'utf8'));
  const artifact={...manifest,courseId,classroomId,stage:{...manifest.stage,id:classroomId},
    scenes:manifest.scenes.map(scene=>({...scene,stageId:classroomId}))};
  await mkdir(path.join(directory, 'audio'), {recursive:true});
  for (const asset of Object.values(artifact.audio)) {
    const name = path.basename(asset.path);
    await copyFile(path.join(source, asset.path), path.join(directory, 'audio', name));
    asset.path = 'audio/' + name;
  }
  const artifactFile = path.join(directory, 'classroom.json');
  await writeFile(artifactFile, JSON.stringify(artifact));
  return {artifactFile, directory, cleanup:()=>rm(directory,{recursive:true,force:true})};
}
